import { NextRequest, NextResponse } from "next/server";
import connect from "@/lib/db";
import { requireCompany } from "@/lib/auth/builderSession";
import { readJsonObject } from "@/lib/auth/vendorSession";
import { accountName } from "@/lib/services/orderService";
import { inviteSupplier } from "@/lib/services/vendorLinks";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";
import { hitRateLimit } from "@/lib/utils/rateLimit";

/**
 * POST /api/suppliers/invite  { clientId, name, phone?, email? }
 * A builder invites a supplier they already buy from (Xsite-Vendor-Plan.md step 14).
 * Emails them when an email is given, and returns shareText for WhatsApp / SMS.
 * If the shop is already live on Xsite, it becomes a favourite at once (kind "linked").
 * When an invited shop goes live later, it becomes a favourite automatically.
 * Owner and admins only; at most 30 invites a day per company.
 */
const INVITES_PER_DAY = 30;

export async function POST(req: NextRequest) {
  const body = await readJsonObject(req);
  if (!body) return errorResponse("Send the invite as a JSON object", 400);

  const session = await requireCompany(req, body.clientId, { manage: true });
  if (session instanceof Response) return session;

  try {
    const limit = await hitRateLimit(`supplier-invite:${session.clientId}`, INVITES_PER_DAY, 24 * 60 * 60);
    if (!limit.allowed) return errorResponse("Too many invites today. Please try again tomorrow.", 429);

    await connect();
    const result = await inviteSupplier({
      clientId: session.clientId,
      invitedBy: session.loginUserId,
      invitedByName: await accountName(session),
      name: body.name,
      phone: body.phone,
      email: body.email,
    });
    if (!result.ok) {
      return NextResponse.json({ success: false, message: result.message, field: result.field }, { status: result.status });
    }

    const { ok: _ok, ...data } = result;
    void _ok;
    const message =
      data.kind === "linked"
        ? `${data.shopName} is already on Xsite. We've sent them a request: you can order once they accept.`
        : data.kind === "connected"
          ? `${data.shopName} is already on Xsite and connected with you.`
        : data.kind === "already_invited"
          ? "You have already invited this supplier. Share the invite again if needed."
          : data.emailSent
            ? "Invite sent by email. You can also share it on WhatsApp."
            : "Invite saved. Share it on WhatsApp or SMS.";
    return successResponse(data, message, data.kind === "invited" ? 201 : 200);
  } catch (error) {
    logger.error("POST /api/suppliers/invite error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to invite the supplier", 500, error);
  }
}
