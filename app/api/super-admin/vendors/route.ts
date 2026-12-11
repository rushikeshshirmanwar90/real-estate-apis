import { NextRequest } from "next/server";
import { authErrorResponse, getSession, superAdminOnlyError } from "@/lib/auth/session";
import { listVendors } from "@/lib/services/vendorAdmin";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

/**
 * GET /api/super-admin/vendors?status=&city=&q=&page=&limit=
 * (Xsite-Vendor-Plan.md step 7) Super-admin only.
 *
 * Every vendor with sign-up date, GSTIN, rating and report count, most-reported
 * first. `counts` gives the number of vendors in each status for the filter tabs.
 */
export async function GET(req: NextRequest) {
  let session;
  try {
    session = await getSession(req, ["superadmin"]);
  } catch (error) {
    return authErrorResponse(error);
  }
  const denied = superAdminOnlyError(session);
  if (denied) return denied;

  try {
    const { searchParams } = new URL(req.url);
    const result = await listVendors({
      status: searchParams.get("status"),
      city: searchParams.get("city"),
      q: searchParams.get("q"),
      page: Number(searchParams.get("page")) || 1,
      limit: Number(searchParams.get("limit")) || 50,
    });
    return successResponse(result, "Vendors");
  } catch (error) {
    logger.error("GET /api/super-admin/vendors error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to load vendors", 500, error);
  }
}
