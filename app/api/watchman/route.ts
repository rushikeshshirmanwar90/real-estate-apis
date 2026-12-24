// GET   /api/watchman?projectId=   a project's watchmen, each with the salary paid so far
// POST  /api/watchman              { projectId, name, phone?, monthlySalary }
// PATCH /api/watchman              { watchmanId, name?, phone?, monthlySalary?, active? }
// Salary is paid through POST /api/otherCost with watchmanId and salaryMonth on the entry.
import { NextRequest } from "next/server";
import { isValidObjectId } from "mongoose";
import connect from "@/lib/db";
import { authStatus, checkValidClient, type Session } from "@/lib/auth";
import { recordAccessError } from "@/lib/auth/session";
import { Projects } from "@/lib/models/Project";
import { OtherCost } from "@/lib/models/Xsite/OtherCost";
import { Watchman } from "@/lib/models/Xsite/Watchman";
import { errorResponse, successResponse } from "@/lib/utils/api-response";

const signIn = async (req: NextRequest): Promise<{ session: Session; denied?: undefined } | { session?: undefined; denied: Response }> => {
  try {
    return { session: await checkValidClient(req, ["user", "superadmin"]) };
  } catch (error) {
    return { denied: errorResponse(error instanceof Error ? error.message : "Unauthorized", authStatus(error)) };
  }
};

/** Checks the fields that were sent; a new watchman needs name and salary */
const readFields = (body: Record<string, unknown>, isNew: boolean) => {
  const fields: { name?: string; phone?: string; monthlySalary?: number; active?: boolean } = {};
  if (isNew || body.name !== undefined) {
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name || name.length > 80) return { error: "Enter the watchman's name" };
    fields.name = name;
  }
  if (body.phone !== undefined) {
    const phone = typeof body.phone === "string" ? body.phone.trim() : "";
    if (phone && !/^\d{10}$/.test(phone)) return { error: "Enter a 10-digit phone number" };
    fields.phone = phone || undefined;
  }
  if (isNew || body.monthlySalary !== undefined) {
    const salary = body.monthlySalary;
    if (typeof salary !== "number" || !Number.isFinite(salary) || salary < 1 || salary > 10_000_000) return { error: "Enter the monthly salary" };
    fields.monthlySalary = salary;
  }
  if (!isNew && body.active !== undefined) {
    if (typeof body.active !== "boolean") return { error: "active must be true or false" };
    fields.active = body.active;
  }
  return { fields };
};

const failure = (error: unknown) => {
  console.error("Watchman API error:", error);
  return errorResponse("Something went wrong. Try again.", 500, error);
};

export const GET = async (req: NextRequest) => {
  const { session, denied } = await signIn(req);
  if (denied) return denied;
  try {
    const projectId = new URL(req.url).searchParams.get("projectId");
    if (!projectId || !isValidObjectId(projectId)) return errorResponse("A valid projectId is required", 400);
    const noAccess = await recordAccessError(session, Projects, projectId);
    if (noAccess) return noAccess;
    await connect();
    const [watchmen, payments] = await Promise.all([
      Watchman.find({ projectId }).sort({ active: -1, createdAt: 1 }).lean(),
      OtherCost.find({ projectId, watchmanId: { $exists: true }, status: "active" })
        .select("watchmanId salaryMonth amount addedAt addedByName")
        .sort({ addedAt: -1 })
        .lean(),
    ]);
    const data = watchmen.map((w) => ({
      ...w,
      payments: (payments as { watchmanId: unknown }[]).filter((p) => String(p.watchmanId) === String(w._id)),
    }));
    return successResponse(data);
  } catch (error) {
    return failure(error);
  }
};

export const POST = async (req: NextRequest) => {
  const { session, denied } = await signIn(req);
  if (denied) return denied;
  try {
    const body = await req.json();
    const { projectId } = body;
    if (typeof projectId !== "string" || !isValidObjectId(projectId)) return errorResponse("A valid projectId is required", 400);
    const noAccess = await recordAccessError(session, Projects, projectId);
    if (noAccess) return noAccess;
    const { fields, error } = readFields(body, true);
    if (error) return errorResponse(error, 400);
    await connect();
    const project = (await Projects.findById(projectId).select("clientId").lean()) as { clientId?: unknown } | null;
    if (!project) return errorResponse("Project not found", 404);
    const watchman = await Watchman.create({ ...fields, projectId, clientId: project.clientId });
    return successResponse({ ...watchman.toObject(), payments: [] }, "Watchman added", 201);
  } catch (error) {
    return failure(error);
  }
};

export const PATCH = async (req: NextRequest) => {
  const { session, denied } = await signIn(req);
  if (denied) return denied;
  try {
    const body = await req.json();
    const { watchmanId } = body;
    if (typeof watchmanId !== "string" || !isValidObjectId(watchmanId)) return errorResponse("A valid watchmanId is required", 400);
    await connect();
    const watchman = await Watchman.findById(watchmanId);
    if (!watchman) return errorResponse("Watchman not found", 404);
    const noAccess = await recordAccessError(session, Projects, String(watchman.projectId));
    if (noAccess) return noAccess;
    const { fields, error } = readFields(body, false);
    if (error) return errorResponse(error, 400);
    watchman.set(fields);
    await watchman.save();
    return successResponse(watchman.toObject(), "Watchman updated");
  } catch (error) {
    return failure(error);
  }
};
