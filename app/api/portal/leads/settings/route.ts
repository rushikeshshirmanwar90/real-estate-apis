import { NextRequest } from "next/server";
import { getCompanyManagerSession } from "@/lib/auth/companyOwner";
import { authErrorResponse } from "@/lib/auth/session";
import { LeadSettings } from "@/lib/models/LeadEnquiry";
import { leadSettings } from "@/lib/services/leadChat";
import { readJson } from "@/lib/services/portalBuildings";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

// PATCH /api/portal/leads/settings { linkOn?, botOn? }
export const PATCH = async (req: NextRequest) => {
  let session;
  try {
    session = await getCompanyManagerSession(req);
  } catch (error) {
    return authErrorResponse(error);
  }
  try {
    const body = await readJson(req);
    const set = Object.fromEntries(["linkOn", "botOn"].filter((k) => typeof body[k] === "boolean").map((k) => [k, body[k]]));
    if (!Object.keys(set).length) return errorResponse("Nothing to change", 400);
    await leadSettings(session.clientId);
    const { code, linkOn, botOn } = (await LeadSettings.findOneAndUpdate({ clientId: session.clientId }, { $set: set }, { new: true }).lean()) as any;
    return successResponse({ code, linkOn, botOn });
  } catch (error) {
    logger.error("PATCH /portal/leads/settings error", error);
    return errorResponse("Failed to save", 500);
  }
};
