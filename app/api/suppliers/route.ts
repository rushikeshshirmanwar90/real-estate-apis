import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { requireCompany } from "@/lib/auth/builderSession";
import { listSuppliers } from "@/lib/services/vendorLinks";
import { catchUpSitePayments } from "@/lib/services/vendorPayments";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

/**
 * GET /api/suppliers?clientId= — a builder company's suppliers (Xsite-Vendor-Plan.md
 * step 14): favourites first, then shops they ordered from, plus pending invites.
 * Any account of the company may read it.
 */
export async function GET(req: NextRequest) {
  const clientId = req.nextUrl.searchParams.get("clientId");
  const session = await requireCompany(req, clientId);
  if (session instanceof Response) return session;

  try {
    await connect();
    // Payments made on the site's material page reach the shop's orders first (idempotent)
    await catchUpSitePayments({ clientId: session.clientId });
    return successResponse(await listSuppliers(session.clientId), "Suppliers");
  } catch (error) {
    logger.error("GET /api/suppliers error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to load your suppliers", 500, error);
  }
}
