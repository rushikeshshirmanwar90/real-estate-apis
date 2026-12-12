import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { clientAccessError } from "@/lib/auth/session";
import { requireLinkCaller } from "@/lib/auth/vendor";
import { VendorInvite } from "@/lib/models/Xsite/VendorInvite";
import { VendorLink } from "@/lib/models/Xsite/VendorLink";
import { customerRows, supplierRows, type LeanLink } from "@/lib/services/vendorLinkRows";
import { smsConfigured } from "@/lib/services/sms";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

/**
 * GET /api/vendor/links (Xsite-Vendor-Plan.md step 14)
 *
 * - A shop: its customers, the builders who ordered from it or invited it,
 *   most recent order first, with order count, value and credit settings.
 * - A builder (?clientId=): the company's suppliers, favourites first, plus the
 *   invites still waiting for the supplier to join. Staff can read the list;
 *   `canManage` says whether this caller may change it (owner only).
 */

const LIST_LIMIT = 500;

export async function GET(req: NextRequest) {
  const caller = await requireLinkCaller(req);
  if (caller instanceof Response) return caller;

  try {
    await connect();

    if (caller.side === "vendor") {
      const links = (await VendorLink.find({ vendorId: caller.vendorId })
        .sort({ lastOrderAt: -1, createdAt: -1 })
        .limit(LIST_LIMIT)
        .lean()) as unknown as LeanLink[];
      return successResponse({ customers: await customerRows(links) });
    }

    const clientId = req.nextUrl.searchParams.get("clientId");
    const denied = clientAccessError(caller.session, clientId);
    if (denied) return denied;

    const [links, invites] = await Promise.all([
      VendorLink.find({ clientId }).sort({ isFavourite: -1, lastOrderAt: -1, createdAt: -1 }).limit(LIST_LIMIT).lean() as unknown as Promise<
        LeanLink[]
      >,
      VendorInvite.find({ clientId, status: "sent" }).sort({ lastSentAt: -1 }).limit(LIST_LIMIT).lean() as unknown as Promise<
        { _id: unknown; name: string; phone?: string; email?: string; sentBy?: { sms?: boolean; email?: boolean }; sendCount?: number; lastSentAt?: Date }[]
      >,
    ]);

    return successResponse({
      suppliers: await supplierRows(links),
      invites: invites.map((i) => ({
        _id: String(i._id),
        name: i.name,
        phone: i.phone ?? null,
        email: i.email ?? null,
        sentBy: { sms: !!i.sentBy?.sms, email: !!i.sentBy?.email },
        sendCount: i.sendCount ?? 0,
        lastSentAt: i.lastSentAt ?? null,
      })),
      canManage: caller.canManage,
      smsEnabled: smsConfigured("supplierInvite"),
    });
  } catch (error) {
    logger.error("Failed to list vendor links", { side: caller.side, error: String(error) });
    return errorResponse("Couldn't load the list. Please try again.", 500, error);
  }
}
