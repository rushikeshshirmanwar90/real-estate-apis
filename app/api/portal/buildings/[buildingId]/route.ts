import { NextRequest } from "next/server";
import { buildingView, withBuilding, type BuildingParams } from "@/lib/services/portalBuildings";
import { successResponse } from "@/lib/utils/api-response";

// GET /api/portal/buildings/[buildingId]
// One building with its floors and flats, read straight from the database
// (GET /api/building is cached for a day).
export const GET = async (req: NextRequest, { params }: BuildingParams) =>
  withBuilding(req, (await params).buildingId, "load the building", async ({ building, project }) =>
    successResponse(await buildingView(building, project))
  );
