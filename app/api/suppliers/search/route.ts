import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { requireCompany } from "@/lib/auth/builderSession";
import { searchShops } from "@/lib/services/vendorLinks";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

/**
 * GET /api/suppliers/search?clientId=&q=
 * Find a live shop to connect with, by shop name, owner, address, city or pin
 * code (2 characters or more). Each result has the full address and where the
 * company stands with it: none, requested, connected or declined. Connected
 * first. The phone number is only included once connected. Any company account
 * may search; only the owner and admins can send a request.
 */
export async function GET(req: NextRequest) {
  const params = req.nextUrl.searchParams;
  const session = await requireCompany(req, params.get("clientId"));
  if (session instanceof Response) return session;

  const q = (params.get("q") ?? "").trim();
  if (q.length < 2) return successResponse({ shops: [] }, "Type at least 2 letters");

  try {
    await connect();
    const shops = await searchShops(session.clientId, q);
    return successResponse({ shops }, `${shops.length} shop${shops.length === 1 ? "" : "s"} found`);
  } catch (error) {
    logger.error("GET /api/suppliers/search error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to search shops", 500, error);
  }
}
