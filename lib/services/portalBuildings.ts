import { NextRequest } from "next/server";
import { Types } from "mongoose";
import connect from "@/lib/db";
import { authErrorResponse } from "@/lib/auth/session";
import { getCompanyManagerSession, type CompanyManagerSession } from "@/lib/auth/companyOwner";
import { Building } from "@/lib/models/Building";
import { Projects } from "@/lib/models/Project";
import { MiniSection } from "@/lib/models/Xsite/mini-section";
import { invalidateBuildingCache } from "@/lib/services/customerLinks";
import { errorResponse } from "@/lib/utils/api-response";
import { MAX_UPPER_FLOORS, slabNumber } from "@/lib/utils/flats";
import { logger } from "@/lib/utils/logger";

export type BuildingParams = { params: Promise<{ buildingId: string }> };

export interface BuildingContext {
  session: CompanyManagerSession;
  /** Hydrated document: change it, then saveBuilding() */
  building: any;
  project: any;
}

/**
 * Loads a building of the signed-in owner/admin's company and runs the handler.
 * Another company's building gives the same 404 as one that doesn't exist.
 */
export const withBuilding = async (
  req: NextRequest,
  buildingId: unknown,
  action: string,
  handler: (ctx: BuildingContext) => Promise<Response>
): Promise<Response> => {
  let session: CompanyManagerSession;
  try {
    session = await getCompanyManagerSession(req);
  } catch (error) {
    return authErrorResponse(error);
  }
  try {
    if (typeof buildingId !== "string" || !Types.ObjectId.isValid(buildingId)) {
      return errorResponse("Building not found", 404);
    }
    await connect();
    const building = await Building.findById(buildingId);
    const project = building
      ? ((await Projects.findById(building.projectId).select("name clientId address area city state images").lean()) as any)
      : null;
    if (!project || String(project.clientId) !== session.clientId) {
      return errorResponse("Building not found", 404);
    }
    return await handler({ session, building, project });
  } catch (error: any) {
    if (error?.name === "VersionError") {
      return errorResponse("Someone else changed this building at the same time. Refresh and try again.", 409);
    }
    logger.error(`Portal: failed to ${action}`, error);
    return errorResponse(`Failed to ${action}`, 500);
  }
};

/** Recounts the stored totals, saves, and drops the cached copies the Xsite app reads. */
export const saveBuilding = async (building: any): Promise<void> => {
  let booked = 0;
  for (const floor of building.floors) {
    // An empty floor keeps its planned number of flats
    if (floor.units.length) floor.totalUnits = floor.units.length;
    floor.totalBookedUnits = floor.units.filter((u: any) => u.status === "Booked").length;
    booked += floor.totalBookedUnits;
  }
  building.totalBookedUnits = booked;
  // Refuse to save over a change made since this copy was read
  building.increment();
  await building.save();
  await invalidateBuildingCache(building);
};

export const readJson = async (req: NextRequest): Promise<any> => {
  try {
    return (await req.json()) ?? {};
  } catch {
    return {};
  }
};

/** totalFloors counts floors above ground only, as the Xsite app and /api/floors do. */
export const syncTotalFloors = (building: any): void => {
  building.totalFloors = building.floors.filter((f: any) => f.floorNumber > 0).length;
};

/** The building's highest slab, counting ones added after it was created. Slab 3 stands for the 3rd floor. */
const countSlabs = async (b: any): Promise<number> => {
  const id = String(b._id);
  const stages = (await MiniSection.find({ $or: [{ sectionId: id }, { "mainSectionDetails.sectionId": id }] }).select("name").lean()) as any[];
  const highest = Math.max(0, ...stages.map((s) => slabNumber(s.name)));
  // An older building may have no stages, only the count saved when it was created
  return Math.min(highest || (b.floors?.length ? 0 : b.totalFloors ?? 0), MAX_UPPER_FLOORS);
};

/** What the portal's building screen needs (no material or cost arrays). */
export const buildingView = async (building: any, project: any) => {
  const b = building.toObject ? building.toObject() : building;
  return {
    _id: String(b._id),
    name: b.name,
    description: b.description ?? "",
    images: b.images ?? [],
    totalFloors: b.totalFloors ?? 0,
    slabs: await countSlabs(b),
    hasBasement: !!b.hasBasement,
    hasGroundFloor: b.hasGroundFloor !== false,
    floors: [...(b.floors ?? [])].sort((x: any, y: any) => x.floorNumber - y.floorNumber),
    project: {
      _id: String(project._id),
      name: project.name,
      address: project.address,
      area: project.area,
      city: project.city,
      state: project.state,
      images: project.images ?? [],
    },
  };
};
