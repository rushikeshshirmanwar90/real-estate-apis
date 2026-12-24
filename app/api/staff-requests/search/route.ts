import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { getCompanyManagerSession, type CompanyManagerSession } from "@/lib/auth/companyOwner";
import { authErrorResponse } from "@/lib/auth/session";
import { searchStaff, staffSearchFilter } from "@/lib/services/staffRequests";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";
import { hitRateLimit } from "@/lib/utils/rateLimit";

// GET /api/staff-requests/search?q=   registered staff by contact number (all
// 10 digits) or name (2+ letters). Owner/admin only.
export const GET = async (req: NextRequest) => {
  let session: CompanyManagerSession;
  try {
    session = await getCompanyManagerSession(req);
  } catch (error) {
    return authErrorResponse(error);
  }

  try {
    const search = staffSearchFilter(new URL(req.url).searchParams.get("q") ?? "");
    if ("error" in search) return errorResponse(search.error, 400);

    // The app searches while typing, so allow plenty, but not enough to copy the staff list
    const limit = await hitRateLimit(`staff-search:${session.loginUserId}`, 200, 600);
    if (!limit.allowed) return errorResponse("Too many searches. Please wait a few minutes and try again.", 429);

    await connect();
    return successResponse(await searchStaff(search.filter, session.clientId), "Staff found");
  } catch (error: unknown) {
    logger.error("GET /api/staff-requests/search error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to search staff", 500, error);
  }
};
