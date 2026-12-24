import { NextRequest } from "next/server";
import { getCompanyManagerSession } from "@/lib/auth/companyOwner";
import { authErrorResponse } from "@/lib/auth/session";
import { LeadEnquiry } from "@/lib/models/LeadEnquiry";
import { leadSettings } from "@/lib/services/leadChat";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

const MAX_LEADS = 2000;

// GET /api/portal/leads → { leads, unfinished, settings }
// Web visitors who left no number can't be contacted, so they are only counted.
export const GET = async (req: NextRequest) => {
  let session;
  try {
    session = await getCompanyManagerSession(req);
  } catch (error) {
    return authErrorResponse(error);
  }
  try {
    const { clientId } = session;
    const [leads, unfinished, { code, linkOn, botOn }] = await Promise.all([
      LeadEnquiry.find({ clientId, expiresAt: { $exists: false } })
        .select("channel name phone lang status heat answers liked visit followUpAt needsTeam lastAt createdAt")
        .sort({ lastAt: -1 }).limit(MAX_LEADS).lean(),
      LeadEnquiry.countDocuments({ clientId, expiresAt: { $exists: true } }),
      leadSettings(clientId),
    ]);
    return successResponse({ leads, unfinished, settings: { code, linkOn, botOn } });
  } catch (error) {
    logger.error("GET /portal/leads error", error);
    return errorResponse("Failed to load your leads", 500);
  }
};
