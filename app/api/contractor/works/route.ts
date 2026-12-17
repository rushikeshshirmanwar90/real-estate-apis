// GET /api/contractor/works?clientId=&projectId=&sectionId=   the works a material usage can be "for" (payments plan, Step 19)
// Names only: contractId, workItemId, name, contractorName. Never a rate or an amount, because site staff use this form.
// `sectionId` may be several ids, comma separated (the app uses both `sectionId` and `_id` of a section). A contractor's
// login gets only his own works.
import { NextRequest, NextResponse } from "next/server";
import { Types } from "mongoose";
import { authErrorResponse, projectAccessError } from "@/lib/auth/session";
import { checkValidClient, type Session } from "@/lib/auth";
import { worksForSection } from "@/lib/services/usageWork";
import * as contractorModels from "@/lib/models/Xsite/Contractor";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import connect from "@/lib/db";
import type { Model } from "mongoose";

const { Contractor } = contractorModels as unknown as { Contractor: Model<Record<string, unknown>> };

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
  await connect();
  const sectionIds = (q.get("sectionId") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  // A contractor sees his own works only
  const own = session.kind === "user" && session.userId && (await Contractor.exists({ staffId: session.userId })) ? session.userId : undefined;
  const works = await worksForSection(projectId, sectionIds.length ? sectionIds : null, own);
  return successResponse(works, "Works") as NextResponse;
};
