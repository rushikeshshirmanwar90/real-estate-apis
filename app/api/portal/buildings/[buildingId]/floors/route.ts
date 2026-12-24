import { NextRequest } from "next/server";
import { buildingView, readJson, saveBuilding, syncTotalFloors, withBuilding, type BuildingParams } from "@/lib/services/portalBuildings";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import {
  MAX_FLATS_PER_REQUEST,
  MAX_FLOORS_PER_REQUEST,
  MAX_UPPER_FLOORS,
  defaultFloorName,
  hasBuyer,
  defaultFloorType,
  isBasement,
  missingFloors,
  parseFloorChanges,
  parseLayouts,
  unitsFromLayouts,
} from "@/lib/utils/flats";

// Floors of a building, for the owner portal. Every call returns the whole building.
//   POST   { from, to, layouts?: [{ count, type, area, carpetArea?, price? }] }
//          adds each floor from..to, with the same flats on every floor
//   POST   { floorNumber, floorName?, floorType?, totalUnits?, description? }   one floor
//   PUT    { hasBasement, hasGroundFloor, upperFloors, description? }   adds whichever are missing
//   PATCH  { floorId, floorName?, floorType?, totalUnits?, description? }
//   DELETE ?floorId=

const inRange = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= -10 && (n as number) <= 200;

const newFloor = (n: number) => ({
  floorNumber: n,
  floorName: defaultFloorName(n),
  floorType: defaultFloorType(n),
  totalUnits: 0,
  totalBookedUnits: 0,
  units: [] as object[],
});

export const POST = async (req: NextRequest, { params }: BuildingParams) =>
  withBuilding(req, (await params).buildingId, "add floors", async ({ building, project }) => {
    const body = await readJson(req);
    if (body.floorNumber !== undefined) {
      const n = body.floorNumber;
      if (!inRange(n)) return errorResponse("Floor number must be between -10 and 200", 400);
      const same = building.floors.find((f: any) => f.floorNumber === n);
      if (same) return errorResponse(`Floor ${n} already exists (${same.floorName || defaultFloorName(n)})`, 409);
      const parsed = parseFloorChanges({ floorName: defaultFloorName(n), ...body });
      if (!parsed.ok) return errorResponse(parsed.error, 400);
      building.floors.push({ ...newFloor(n), ...parsed.data });
      syncTotalFloors(building);
      await saveBuilding(building);
      return successResponse(await buildingView(building, project), "Floor added", 201);
    }

    const { from, to } = body;
    if (!inRange(from) || !inRange(to)) return errorResponse("Floor numbers must be between -10 and 200", 400);
    if (from > to) return errorResponse("The last floor can't be below the first", 400);
    const count = to - from + 1;
    if (count > MAX_FLOORS_PER_REQUEST) return errorResponse(`Add at most ${MAX_FLOORS_PER_REQUEST} floors at a time`, 400);

    const parsed = parseLayouts(body.layouts ?? []);
    if (!parsed.ok) return errorResponse(parsed.error, 400);
    const layouts = parsed.data;
    if (layouts.length && from < 0) return errorResponse("Flats can't be added to basement floors", 400);
    if (layouts.reduce((n, l) => n + l.count, 0) * count > MAX_FLATS_PER_REQUEST) {
      return errorResponse(`Add at most ${MAX_FLATS_PER_REQUEST} flats at a time`, 400);
    }

    const taken = new Set(building.floors.map((f: any) => f.floorNumber));
    const clash = Array.from({ length: count }, (_, i) => from + i).filter((n) => taken.has(n));
    if (clash.length) return errorResponse(`Already added: ${clash.map(defaultFloorName).join(", ")}`, 409);

    for (let n = from; n <= to; n++) {
      const units = unitsFromLayouts(n, [], layouts);
      building.floors.push({ ...newFloor(n), units });
    }
    syncTotalFloors(building);
    await saveBuilding(building);
    return successResponse(await buildingView(building, project), `${count} floor(s) added`, 201);
  });

// Sets up the whole building in one go, as the Xsite app does. Floors that already
// exist are left as they are, so it can be used again to add more floors.
export const PUT = async (req: NextRequest, { params }: BuildingParams) =>
  withBuilding(req, (await params).buildingId, "set up the floors", async ({ building, project }) => {
    const { hasBasement, hasGroundFloor, upperFloors, description } = await readJson(req);
    if (typeof hasBasement !== "boolean" || typeof hasGroundFloor !== "boolean") return errorResponse("Say whether there is a basement and a ground floor", 400);
    if (!Number.isInteger(upperFloors) || upperFloors < 0 || upperFloors > MAX_UPPER_FLOORS) {
      return errorResponse(`Upper floors must be a whole number, ${MAX_UPPER_FLOORS} at most`, 400);
    }
    if (description !== undefined && (typeof description !== "string" || description.length > 2000)) {
      return errorResponse("Description must be at most 2000 characters", 400);
    }
    const existing: number[] = building.floors.map((f: any) => f.floorNumber);
    const missing = missingFloors({ hasBasement, hasGroundFloor, upperFloors }, existing);
    for (const n of missing) building.floors.push(newFloor(n));
    building.hasBasement = hasBasement || existing.some((n) => n < 0);
    building.hasGroundFloor = hasGroundFloor || existing.includes(0);
    if (description !== undefined) building.description = description.trim();
    syncTotalFloors(building);
    await saveBuilding(building);
    return successResponse(await buildingView(building, project), `${missing.length} floor(s) added`);
  });

export const PATCH = async (req: NextRequest, { params }: BuildingParams) =>
  withBuilding(req, (await params).buildingId, "update the floor", async ({ building, project }) => {
    const body = await readJson(req);
    const floor = building.floors.id(String(body.floorId ?? ""));
    if (!floor) return errorResponse("Floor not found", 404);
    const parsed = parseFloorChanges(body);
    if (!parsed.ok) return errorResponse(parsed.error, 400);
    if (floor.units.length && isBasement({ floorNumber: floor.floorNumber, floorName: parsed.data.floorName })) {
      return errorResponse("A floor with flats can't be a basement", 400);
    }
    floor.set(parsed.data);
    await saveBuilding(building);
    return successResponse(await buildingView(building, project), "Floor saved");
  });

export const DELETE = async (req: NextRequest, { params }: BuildingParams) =>
  withBuilding(req, (await params).buildingId, "delete the floor", async ({ building, project }) => {
    const floor = building.floors.id(new URL(req.url).searchParams.get("floorId") ?? "");
    if (!floor) return errorResponse("Floor not found", 404);
    const withBuyer = floor.units.filter((u: any) => hasBuyer(u));
    if (withBuyer.length) {
      return errorResponse(`Remove the buyer from ${withBuyer.map((u: any) => u.unitNumber).join(", ")} before deleting this floor`, 409);
    }
    building.floors.pull(floor._id);
    syncTotalFloors(building);
    await saveBuilding(building);
    return successResponse(await buildingView(building, project), "Floor deleted");
  });
