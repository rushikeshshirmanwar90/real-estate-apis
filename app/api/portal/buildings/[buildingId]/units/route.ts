import { NextRequest } from "next/server";
import { buildingView, readJson, saveBuilding, withBuilding, type BuildingParams } from "@/lib/services/portalBuildings";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import {
  MAX_FLATS_PER_FLOOR,
  hasBuyer,
  isBasement,
  parseLayouts,
  parseUnitChanges,
  unitStatus,
  unitsFromLayouts,
} from "@/lib/utils/flats";

// Flats of a building, for the owner portal. Every call returns the whole building.
//   POST   { floorId, unit: { unitNumber, type, area, ... } }   one flat with its details
//   POST   { floorId, layouts: [{ count, type, area, carpetArea?, price? }] }
//   PATCH  { unitIds, changes }   one flat, or the same change on many
//   DELETE { unitIds }
// Changes are all-or-nothing: if one flat can't be changed, none are.

const pick = (building: any, unitIds: unknown): { floor: any; unit: any }[] | null => {
  if (!Array.isArray(unitIds) || !unitIds.length) return null;
  const wanted = new Set(unitIds.map(String));
  const found = building.floors.flatMap((floor: any) =>
    floor.units.filter((u: any) => wanted.has(String(u._id))).map((unit: any) => ({ floor, unit }))
  );
  return found.length === wanted.size ? found : null;
};

const NOT_FOUND = "Some of these flats no longer exist. Refresh and try again.";

export const POST = async (req: NextRequest, { params }: BuildingParams) =>
  withBuilding(req, (await params).buildingId, "add flats", async ({ building, project }) => {
    const body = await readJson(req);
    const floor = building.floors.id(String(body.floorId ?? ""));
    if (!floor) return errorResponse("Floor not found", 404);
    if (isBasement(floor)) return errorResponse("Flats can't be added to basement floors", 400);
    if (body.unit !== undefined) {
      const one = parseUnitChanges({ unitNumber: "", type: "", area: 0, ...body.unit });
      if (!one.ok) return errorResponse(one.error, 400);
      const { status = "Available", buyer = null, ...details } = one.data;
      if (floor.units.length >= MAX_FLATS_PER_FLOOR) return errorResponse(`A floor can have at most ${MAX_FLATS_PER_FLOOR} flats`, 400);
      if (floor.units.some((u: any) => u.unitNumber === details.unitNumber)) {
        return errorResponse(`${details.unitNumber} is already used on this floor`, 409);
      }
      if (status === "Available" && buyer) return errorResponse("A flat with a buyer can't be available. Choose Reserved, Booked or Sold.", 400);
      const booked = status === "Booked" || status === "Sold";
      floor.units.push({
        ...Object.fromEntries(Object.entries(details).filter(([, v]) => v !== null)),
        status: status === "Sold" ? "Booked" : status,
        sold: status === "Sold",
        ...(buyer && { customerInfo: { name: buyer.name || null, phone: buyer.phone || null, email: buyer.email || null } }),
        ...(booked && { bookingDate: new Date() }),
      });
      await saveBuilding(building);
      return successResponse(await buildingView(building, project), `Flat ${details.unitNumber} added`, 201);
    }

    const parsed = parseLayouts(body.layouts);
    if (!parsed.ok) return errorResponse(parsed.error, 400);
    if (!parsed.data.length) return errorResponse("Add at least one kind of flat", 400);

    const units = unitsFromLayouts(floor.floorNumber, floor.units.map((u: any) => u.unitNumber), parsed.data);
    if (floor.units.length + units.length > MAX_FLATS_PER_FLOOR) {
      return errorResponse(`A floor can have at most ${MAX_FLATS_PER_FLOOR} flats`, 400);
    }
    floor.units.push(...units);
    await saveBuilding(building);
    return successResponse(await buildingView(building, project), `${units.length} flat(s) added`, 201);
  });

export const PATCH = async (req: NextRequest, { params }: BuildingParams) =>
  withBuilding(req, (await params).buildingId, "update flats", async ({ building, project }) => {
    const body = await readJson(req);
    const picked = pick(building, body.unitIds);
    if (!picked) return errorResponse(NOT_FOUND, 404);
    const parsed = parseUnitChanges(body.changes);
    if (!parsed.ok) return errorResponse(parsed.error, 400);
    const { status, buyer, unitNumber, ...details } = parsed.data;

    if (picked.length > 1 && (unitNumber !== undefined || buyer !== undefined)) {
      return errorResponse("Change the flat number or buyer one flat at a time", 400);
    }

    for (const { floor, unit } of picked) {
      const name = `Flat ${unit.unitNumber}`;
      const linked = !!unit.customerInfo?.customerId;

      if (unitNumber !== undefined && unitNumber !== unit.unitNumber) {
        if (floor.units.some((u: any) => u !== unit && u.unitNumber === unitNumber)) {
          return errorResponse(`${unitNumber} is already used on this floor`, 409);
        }
        unit.unitNumber = unitNumber;
      }

      // The buyer's own login shows this flat, so the link has to go first
      if (linked && buyer !== undefined) {
        return errorResponse(`${name} is linked to a customer login. Unlink the customer before changing the buyer.`, 409);
      }
      if (linked && status && status !== "Booked" && status !== "Sold") {
        return errorResponse(`${name} is linked to a customer login. Unlink the customer first.`, 409);
      }
      if (status === "Available" && (buyer === undefined ? hasBuyer(unit) : buyer !== null)) {
        return errorResponse(`${name} has a buyer. Remove the buyer to make it available.`, 409);
      }

      if (buyer !== undefined) {
        // Keep pricing fields (finalPrice…) that this form doesn't show
        const current = unit.toObject().customerInfo ?? {};
        unit.set("customerInfo", buyer ? { ...current, name: buyer.name || null, phone: buyer.phone || null, email: buyer.email || null } : null);
      }
      if (status && status !== unitStatus(unit)) {
        unit.sold = status === "Sold";
        unit.status = status === "Sold" ? "Booked" : status;
        if (unit.status !== "Booked") unit.bookingDate = undefined;
        else if (!unit.bookingDate) unit.bookingDate = new Date();
      }
      for (const [key, value] of Object.entries(details)) unit.set(key, value === null ? undefined : value);
    }

    await saveBuilding(building);
    return successResponse(await buildingView(building, project), `${picked.length} flat(s) updated`);
  });

export const DELETE = async (req: NextRequest, { params }: BuildingParams) =>
  withBuilding(req, (await params).buildingId, "delete flats", async ({ building, project }) => {
    const picked = pick(building, (await readJson(req)).unitIds);
    if (!picked) return errorResponse(NOT_FOUND, 404);
    const withBuyer = picked.filter(({ unit }) => hasBuyer(unit));
    if (withBuyer.length) {
      return errorResponse(`Remove the buyer from ${withBuyer.map(({ unit }) => unit.unitNumber).join(", ")} before deleting`, 409);
    }
    for (const { floor, unit } of picked) {
      floor.units.pull(unit._id);
      floor.totalUnits = floor.units.length;
    }
    await saveBuilding(building);
    return successResponse(await buildingView(building, project), `${picked.length} flat(s) deleted`);
  });
