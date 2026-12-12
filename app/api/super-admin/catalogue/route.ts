import { NextRequest } from "next/server";
import { authErrorResponse, getSession, superAdminOnlyError } from "@/lib/auth/session";
import { listShopItems } from "@/lib/services/catalogueAdmin";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

/**
 * GET /api/super-admin/catalogue?status=active|hidden&q=&page=&limit=
 * Products shops added to the catalogue (decision 12 Dec 2026), newest first,
 * with the shop that added each and how many shops sell it. Super-admin only.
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
    const result = await listShopItems({
      status: searchParams.get("status"),
      q: searchParams.get("q"),
      page: Number(searchParams.get("page")) || 1,
      limit: Number(searchParams.get("limit")) || 50,
    });
    return successResponse(result, "Shop-added catalogue products");
  } catch (error) {
    logger.error("GET /api/super-admin/catalogue error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to load catalogue products", 500, error);
  }
}
