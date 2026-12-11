// lib/services/customerLinks.ts
// Links between customer logins (Customer) and what they own:
//  - apartment flats: Building.floors[].units[].customerInfo.customerId  <->  Customer.myFlats
//  - row-house houses: Building.ownerInfo.customerId (Building.rowHouseId set)  <->  Customer.myHouses
import { Types } from "mongoose";
import { Building } from "@/lib/models/Building";
import { RowHouse } from "@/lib/models/RowHouse";
import { safeRedisDelCache } from "@/lib/utils/redis-helpers";

/** LoginUser types that may link buyers to homes (owner/admin); staff may not. */
export const LINKER_USER_TYPES = ["admin", "clients", "users"];

/** Indian mobile numbers: keep digits, drop a leading 91/0 country/trunk prefix */
export const normalizePhone = (raw: unknown): string => {
  let digits = typeof raw === "string" || typeof raw === "number" ? String(raw).replace(/\D/g, "") : "";
  if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
  if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  return digits;
};

/**
 * Payload of a customer's QR code, shared with the real-estate-app customer app:
 * JSON { customerId, mobile, timestamp }. Builders scan it in xsite to add the customer.
 */
export const buildCustomerQrData = (customerId: string, mobile: string): string =>
  JSON.stringify({ customerId, mobile, timestamp: new Date().toISOString() });

/** True when the building (a flat building or a house) has any unit/house linked to a customer. */
export const buildingHasLinkedCustomers = (building: any): boolean => {
  if (!building) return false;
  if (building.ownerInfo?.customerId) return true;
  return (building.floors || []).some((f: any) =>
    (f.units || []).some((u: any) => !!u.customerInfo?.customerId)
  );
};

/** Number of houses in a row house that are linked to a customer. */
export const countLinkedHouses = async (rowHouseId: string | Types.ObjectId): Promise<number> =>
  Building.countDocuments({ rowHouseId, "ownerInfo.customerId": { $exists: true, $ne: null } });

/** Keeps RowHouse.bookedHouse in step with the houses that have an owner. */
export const syncRowHouseBookedCount = async (rowHouseId: string | Types.ObjectId): Promise<void> => {
  const booked = await countLinkedHouses(rowHouseId);
  await RowHouse.updateOne({ _id: rowHouseId }, { $set: { bookedHouse: booked } });
};

/** Message used when a delete/status change would orphan a customer's link. */
export const LINKED_CUSTOMER_MESSAGE =
  "Customers are linked to this. Unlink them before deleting it.";

/** Drops cached copies of a building after its owner links change (GET /api/building caches them). */
export const invalidateBuildingCache = async (building: any): Promise<void> => {
  const keys = [`building:${building._id}`, "buildings:all"];
  if (building.projectId) keys.push(`buildings:project:${building.projectId}`);
  if (building.rowHouseId) keys.push(`buildings:rowHouse:${building.rowHouseId}`);
  await safeRedisDelCache(...keys);
};
