import { NextRequest, NextResponse } from "next/server";
import connect from "@/lib/db";
import { invalidIdError, readJsonObject, requireVendor } from "@/lib/auth/vendorSession";
import { setVendorTerms } from "@/lib/services/vendorLinks";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

/**
 * PATCH /api/vendor/links/[id]  { creditLimit? (paise), creditDays?, blocked? }
 * A vendor sets credit terms for a builder, or blocks them (a blocked builder
 * can't see or order from the shop). Xsite-Vendor-Plan.md step 14.
 */
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await requireVendor(req);
  if (session instanceof Response) return session;
  const { id } = await params;
  const bad = invalidIdError(id, "Customer");
  if (bad) return bad;

  const body = await readJsonObject(req);
  if (!body) return errorResponse("Send the change as a JSON object", 400);

  try {
    await connect();
    const result = await setVendorTerms({
      vendorId: session.vendorId,
      linkId: id,
      creditLimit: body.creditLimit,
      creditDays: body.creditDays,
      blocked: body.blocked,
    });
    if (!result.ok) {
      return NextResponse.json({ success: false, message: result.message, field: result.field }, { status: result.status });
    }
    const { link } = result;
    logger.info("Vendor customer terms changed", { vendorId: session.vendorId, linkId: id, blocked: link.blockedByVendor });
    return successResponse(
      { linkId: id, creditLimit: link.creditLimit, creditDays: link.creditDays, blocked: !!link.blockedByVendor },
      link.blockedByVendor ? "Builder blocked" : "Saved"
    );
  } catch (error) {
    logger.error("PATCH /api/vendor/links/[id] error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to save", 500, error);
  }
}
