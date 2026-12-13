import { NextRequest } from "next/server";
import { Types, type Model } from "mongoose";
import { authErrorResponse, getSession, projectAccessError } from "@/lib/auth/session";
import { readJsonObject } from "@/lib/auth/vendorSession";
import connect from "@/lib/db";
import * as projectModels from "@/lib/models/Project";
import { marketplaceChanged } from "@/lib/services/marketplaceCache";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

// The Projects model is declared without types
const { Projects } = projectModels as unknown as { Projects: Model<{ latitude?: number; longitude?: number }> };

/**
 * PATCH /api/project/[id]/location  { latitude, longitude }
 * Pins the project site once, so the marketplace can find shops that deliver
 * there (Xsite-Vendor-Plan.md step 16, plan Q5). Only these two fields change.
 * Anyone with access to the project may pin it (staff are usually on site).
 */
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  let session;
  try {
    session = await getSession(req);
  } catch (error) {
    return authErrorResponse(error);
  }
  const { id } = await params;
  const denied = await projectAccessError(session, id);
  if (denied) return denied;

  const body = await readJsonObject(req);
  if (!body) return errorResponse("Send the location as a JSON object", 400);
  const latitude = Number(body.latitude);
  const longitude = Number(body.longitude);
  if (
    body.latitude === null || body.longitude === null || body.latitude === undefined || body.longitude === undefined ||
    !Number.isFinite(latitude) || !Number.isFinite(longitude) ||
    Math.abs(latitude) > 90 || Math.abs(longitude) > 180 || (latitude === 0 && longitude === 0)
  ) {
    return errorResponse("Send the site's latitude and longitude", 400);
  }

  try {
    await connect();
    const updated = await Projects.findOneAndUpdate(
      { _id: new Types.ObjectId(id) },
      { $set: { latitude: Math.round(latitude * 1e6) / 1e6, longitude: Math.round(longitude * 1e6) / 1e6 } },
      { new: true, projection: "latitude longitude", lean: true }
    );
    if (!updated) return errorResponse("Project not found", 404);
    // Searches for this site are cached by its location, but clear them anyway
    await marketplaceChanged();
    logger.info("Project site pinned", { projectId: id });
    return successResponse({ projectId: id, latitude: updated.latitude, longitude: updated.longitude }, "Site location saved");
  } catch (error) {
    logger.error("PATCH /api/project/[id]/location error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to save the site location", 500, error);
  }
}
