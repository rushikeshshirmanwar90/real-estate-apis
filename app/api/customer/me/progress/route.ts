import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { authStatus } from "@/lib/auth";
import { requireCustomer } from "@/lib/auth/customer";
import { getOwnedSectionIds, getSectionProgress } from "@/lib/services/customerProperties";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { isValidObjectId } from "@/lib/utils/validation";
import { logger } from "@/lib/utils/logger";

// GET /api/customer/me/progress?sectionId=  (customerlogin.md §3.5)
// Work stages and phases of a building (or row-house house) the customer owns a home in.
// 403 for any other building. Internal tracker fields are stripped in getSectionProgress.
export const GET = async (req: NextRequest) => {
  let customerId: string;
  try {
    customerId = (await requireCustomer(req)).customerId;
  } catch (error) {
    return errorResponse(error instanceof Error ? error.message : "Unauthorized", authStatus(error));
  }

  try {
    const sectionId = new URL(req.url).searchParams.get("sectionId");
    if (!sectionId || !isValidObjectId(sectionId)) return errorResponse("A valid sectionId is required", 400);

    await connect();
    const owned = await getOwnedSectionIds(customerId);
    if (!owned.has(sectionId)) {
      return errorResponse("You can only view progress for a building you own a home in.", 403);
    }

    return successResponse(await getSectionProgress(sectionId), "Progress");
  } catch (error: unknown) {
    logger.error("GET /api/customer/me/progress error", {
      error: error instanceof Error ? error.message : String(error),
    });
    return errorResponse("Failed to load progress", 500, error);
  }
};
