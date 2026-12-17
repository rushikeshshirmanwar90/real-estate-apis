// PATCH /api/material-usage/[usageId]/work   { projectId, work: {type, contractId?, workItemId?, name?} | null }
// Add, change or clear the work a usage was for (payments plan, Step 19). It is only a label: the quantity and the
// cost are never touched.
import { NextRequest, NextResponse } from "next/server";
import { Types } from "mongoose";
import { authErrorResponse, projectAccessError } from "@/lib/auth/session";
import { checkValidClient, type Session } from "@/lib/auth";
import connect from "@/lib/db";
import { Projects } from "@/lib/models/Project";
import { resolveWork } from "@/lib/services/usageWork";
import { errorResponse, successResponse } from "@/lib/utils/api-response";

export const PATCH = async (req: NextRequest, { params }: { params: Promise<{ usageId: string }> }) => {
  let session: Session;
  try {
    session = await checkValidClient(req, ["user", "superadmin"]);
  } catch (error) {
    return authErrorResponse(error);
  }
  const { usageId } = await params;
  const body = (await req.json().catch(() => null)) as { projectId?: string; work?: unknown } | null;
  if (!body || !Types.ObjectId.isValid(String(body.projectId)) || !Types.ObjectId.isValid(usageId)) return errorResponse("projectId and a valid usage are required", 400);
  const denied = await projectAccessError(session, String(body.projectId));
  if (denied) return denied as NextResponse;
  await connect();

  const clearing = body.work === null;
  const { work, dropped } = clearing ? { work: undefined, dropped: false } : await resolveWork(String(body.projectId), body.work);
  if (!clearing && !work) return errorResponse(dropped ? "That work isn't on this project any more." : "Choose a work or type one.", 400);

  const res = await Projects.updateOne(
    { _id: new Types.ObjectId(String(body.projectId)), "MaterialUsed._id": new Types.ObjectId(usageId) },
    clearing ? { $unset: { "MaterialUsed.$.work": "" } } : { $set: { "MaterialUsed.$.work": work } }
  );
  if (res.matchedCount === 0) return errorResponse("Usage not found", 404);
  return successResponse({ usageId, work: work ?? null }, "Work saved");
};
