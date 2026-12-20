// GET /api/analytics/work-costs?projectId=          the project's contractor works (contract types) with their cost (Insights)
// GET /api/analytics/work-costs?projectId=&work=     one work: material, each contractor's bills and attendance
// Read only, whole paise. Owner, admin or an active partner on the site; everyone else is refused.
import { NextRequest, NextResponse } from "next/server";
import { Types } from "mongoose";
import { authErrorResponse, projectAccessError } from "@/lib/auth/session";
import { checkValidClient, type Session } from "@/lib/auth";
import { isOwnerOrAdmin } from "@/lib/auth/contractorAccess";
import { isStaffActivePartnerOnProject } from "@/lib/services/partnershipService";
import { workCosts, workDetail } from "@/lib/services/workCosts";
import { errorResponse, successResponse } from "@/lib/utils/api-response";

export const GET = async (req: NextRequest) => {
  let session: Session;
  try {
    session = await checkValidClient(req, ["user", "superadmin"]);
  } catch (error) {
    return authErrorResponse(error);
  }
  const q = new URL(req.url).searchParams;
  const projectId = q.get("projectId") ?? "";
  if (!Types.ObjectId.isValid(projectId)) return errorResponse("projectId is required", 400);
  const denied = await projectAccessError(session, projectId);
  if (denied) return denied;
  const partner =
    session.kind === "user" && session.userType === "staff" && !!session.userId && (await isStaffActivePartnerOnProject(session.userId, projectId));
  if (!isOwnerOrAdmin(session) && !partner) return errorResponse("Only the owner, an admin or a partner on this site can see costs.", 403);

  const work = q.get("work");
  const data = work ? await workDetail(projectId, work) : await workCosts(projectId);
  if (!data) return errorResponse(work ? "Work not found on this project" : "Project not found", 404);
  return successResponse(data, "Work costs") as NextResponse;
};
