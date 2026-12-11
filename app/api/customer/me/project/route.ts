import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { authStatus } from "@/lib/auth";
import { requireCustomer } from "@/lib/auth/customer";
import { Projects } from "@/lib/models/Project";
import { Client } from "@/lib/models/super-admin/Client";
import { ConstructionTracker } from "@/lib/models/Xsite/construction-tracker";
import { getOwnedProjectIds } from "@/lib/services/customerProperties";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { isValidObjectId } from "@/lib/utils/validation";
import { logger } from "@/lib/utils/logger";

// GET /api/customer/me/project?id=  (customerlogin.md §3.5)
// Public-facing facts about a project the customer owns a home in. 403 otherwise.
// Deliberately leaves out budget, spending, materials, labour, staff and costs.
const SECTION_KIND: Record<string, string> = { building: "Building", "row house": "Row houses", other: "Other" };

export const GET = async (req: NextRequest) => {
  let customerId: string;
  try {
    customerId = (await requireCustomer(req)).customerId;
  } catch (error) {
    return errorResponse(error instanceof Error ? error.message : "Unauthorized", authStatus(error));
  }

  try {
    const id = new URL(req.url).searchParams.get("id");
    if (!id || !isValidObjectId(id)) return errorResponse("A valid project id is required", 400);

    await connect();
    const owned = await getOwnedProjectIds(customerId);
    if (!owned.has(id)) {
      return errorResponse("You can only view projects you own a home in.", 403);
    }

    const project = (await Projects.findById(id)
      .select("name images state city area address description projectType clientId section createdAt")
      .lean()) as any;
    if (!project) return errorResponse("Project not found", 404);

    const [builder, trackers] = await Promise.all([
      project.clientId
        ? (Client.findById(project.clientId).select("name phoneNumber email logo").lean() as Promise<any>)
        : Promise.resolve(null),
      ConstructionTracker.find({ projectId: id }).select("overallProgress").lean() as Promise<any[]>,
    ]);

    const overallProgress = trackers.length
      ? Math.round(trackers.reduce((s, t) => s + (Number(t.overallProgress) || 0), 0) / trackers.length)
      : null;

    return successResponse(
      {
        _id: String(project._id),
        name: project.name,
        images: Array.isArray(project.images) ? project.images : [],
        address: project.address || null,
        area: project.area || null,
        city: project.city || null,
        state: project.state || null,
        description: project.description || null,
        projectType: project.projectType || "ongoing",
        isCompleted: project.projectType === "completed",
        sections: (project.section || []).map((s: any) => ({
          name: s.name,
          type: s.type,
          kindLabel: SECTION_KIND[s.type] || "Section",
        })),
        overallProgress,
        builder: builder
          ? { name: builder.name || null, phoneNumber: builder.phoneNumber || null, email: builder.email || null, logo: builder.logo || null }
          : null,
        createdAt: project.createdAt || null,
      },
      "Project"
    );
  } catch (error: unknown) {
    logger.error("GET /api/customer/me/project error", {
      error: error instanceof Error ? error.message : String(error),
    });
    return errorResponse("Failed to load the project", 500, error);
  }
};
