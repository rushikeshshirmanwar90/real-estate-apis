import { NextRequest } from "next/server";
import { catchUpSitePayments } from "@/lib/services/vendorPayments";
import connect from "@/lib/db";
import { requireVendor } from "@/lib/auth/vendorSession";
import { listCustomerRequests, listCustomers } from "@/lib/services/vendorLinks";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

/**
 * GET /api/vendor/links?q= — the vendor's Customers tab (Xsite-Vendor-Plan.md step 14):
 * requests: builders waiting for the shop to accept (newest first; not filtered by q);
 * customers: connected builders, those who ordered or invited the shop, and any it
 * blocked, with order count, total, and credit terms. Never shows whether a builder
 * blocked or favourited the shop.
 */
export async function GET(req: NextRequest) {
  const session = await requireVendor(req);
  if (session instanceof Response) return session;

  try {
    await connect();
    // Payments made on the site's material page reach the shop's orders first (idempotent)
    await catchUpSitePayments({ vendorId: session.vendorId });
    const [customers, requests] = await Promise.all([
      listCustomers(session.vendorId, req.nextUrl.searchParams.get("q") ?? undefined),
      listCustomerRequests(session.vendorId),
    ]);
    return successResponse({ customers, requests }, "Customers");
  } catch (error) {
    logger.error("GET /api/vendor/links error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to load your customers", 500, error);
  }
}
