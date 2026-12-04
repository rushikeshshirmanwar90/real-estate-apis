import { NextRequest } from "next/server";
import { Types } from "mongoose";
import connect from "@/lib/db";
import { Projects } from "@/lib/models/Project";
import { authErrorResponse } from "@/lib/auth/session";
import { getCompanyManagerSession } from "@/lib/auth/companyOwner";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

// GET /api/portal/projects
// Lightweight list of the signed-in company's projects for the owner portal.
// Unlike GET /api/project it skips the heavy material/labour arrays (sending
// cost totals instead) and is never cached, so edits show up immediately.
// Creating, editing and deleting still go through /api/project.

export const GET = async (req: NextRequest) => {
  let session;
  try {
    session = await getCompanyManagerSession(req);
  } catch (error) {
    return authErrorResponse(error);
  }

  try {
    await connect();
    if (!Types.ObjectId.isValid(session.clientId)) {
      return successResponse([]);
    }

    const projects = await Projects.aggregate([
      { $match: { clientId: new Types.ObjectId(session.clientId) } },
      { $sort: { createdAt: -1 } },
      {
        $project: {
          name: 1,
          description: 1,
          address: 1,
          area: 1,
          city: 1,
          state: 1,
          projectType: 1,
          isCompleted: 1,
          budget: 1,
          spent: 1,
          progress: 1,
          siteEngineer: 1,
          createdAt: 1,
          updatedAt: 1,
          coverImage: { $arrayElemAt: [{ $ifNull: ["$images", []] }, 0] },
          imageCount: { $size: { $ifNull: ["$images", []] } },
          sections: {
            $map: {
              input: { $ifNull: ["$section", []] },
              as: "s",
              in: { type: "$$s.type", isCompleted: "$$s.isCompleted" },
            },
          },
          staffCount: { $size: { $ifNull: ["$assignedStaff", []] } },
          materialCost: { $sum: "$MaterialUsed.totalCost" },
          laborCost: { $sum: "$Labors.totalCost" },
          otherCost: { $sum: "$OtherCosts.amount" },
        },
      },
    ]);

    return successResponse(projects, `Retrieved ${projects.length} project(s)`);
  } catch (error) {
    logger.error("GET /portal/projects error", error);
    return errorResponse("Failed to load projects", 500);
  }
};
