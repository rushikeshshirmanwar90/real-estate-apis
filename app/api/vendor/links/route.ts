import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { requireVendor } from "@/lib/auth/vendorSession";
import { listCustomers } from "@/lib/services/vendorLinks";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

/**
 * GET /api/vendor/links?q= — the vendor's Customers tab (Xsite-Vendor-Plan.md step 14):
 * builders who ordered, invited the shop, or were blocked by it, with order count,
 * total, and credit terms. Never shows whether a builder blocked or favourited the shop.
 */
export async function GET(req: NextRequest) {
  const session = await requireVendor(req);
  if (session instanceof Response) return session;

  try {
    await connect();
    const customers = await listCustomers(session.vendorId, req.nextUrl.searchParams.get("q") ?? undefined);
    return successResponse({ customers }, "Customers");
  } catch (error) {
    logger.error("GET /api/vendor/links error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to load your customers", 500, error);
  }
}
