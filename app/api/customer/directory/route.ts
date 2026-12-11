import { NextRequest } from "next/server";
import { Types } from "mongoose";
import connect from "@/lib/db";
import { checkValidClient, authStatus, type Session } from "@/lib/auth";
import { Building } from "@/lib/models/Building";
import { Projects } from "@/lib/models/Project";
import { Customer } from "@/lib/models/users/Customer";
import { LINKER_USER_TYPES, normalizePhone } from "@/lib/services/customerLinks";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { isValidObjectId } from "@/lib/utils/validation";
import { logger } from "@/lib/utils/logger";

// GET /api/customer/directory — the builder's customers (flat/house buyers), owner/admin only.
//   ?customerId=&mobile=   look up one customer from their scanned QR code. Both must match,
//                          so a customer id alone can't be used to read someone's details.
//   (no params)            every customer of this builder, with the homes linked to them.
// Super-admin passes ?clientId= to pick the builder.

export interface DirectoryHome {
  kind: "flat" | "house";
  buildingId: string;
  unitId: string | null;
  label: string;
  buildingName: string;
  projectId: string;
  projectName: string;
}

const builderOf = (session: Session, req: NextRequest): string | null => {
  if (session.kind === "user") return session.clientIds[0] ?? null;
  if (session.kind === "superadmin") return new URL(req.url).searchParams.get("clientId");
  return null;
};

const publicCustomer = (c: any) => ({
  _id: String(c._id),
  firstName: c.firstName,
  lastName: c.lastName,
  email: c.email,
  phoneNumber: c.phoneNumber,
  verified: Boolean(c.verified),
  createdAt: c.createdAt ?? null,
});

/** Homes linked to each of these customers, read from the Building side. */
const homesByCustomer = async (customerIds: string[]): Promise<Map<string, DirectoryHome[]>> => {
  const map = new Map<string, DirectoryHome[]>(customerIds.map((id) => [id, []]));
  if (customerIds.length === 0) return map;

  const idSet = new Set(customerIds);
  const objectIds = customerIds.filter((id) => Types.ObjectId.isValid(id)).map((id) => new Types.ObjectId(id));
  const buildings = (await Building.find({
    $or: [
      { "floors.units.customerInfo.customerId": { $in: customerIds } },
      { "ownerInfo.customerId": { $in: objectIds } },
    ],
  })
    .select("name projectId rowHouseId ownerInfo floors.floorNumber floors.units._id floors.units.unitNumber floors.units.customerInfo.customerId")
    .lean()) as any[];

  const projectIds = [...new Set(buildings.map((b) => String(b.projectId)))];
  const projects = (await Projects.find({ _id: { $in: projectIds } }).select("name").lean()) as any[];
  const projectName = new Map(projects.map((p) => [String(p._id), p.name as string]));

  for (const b of buildings) {
    const base = {
      buildingId: String(b._id),
      buildingName: b.name,
      projectId: String(b.projectId),
      projectName: projectName.get(String(b.projectId)) || "Project",
    };
    const owner = b.ownerInfo?.customerId ? String(b.ownerInfo.customerId) : null;
    if (b.rowHouseId && owner && idSet.has(owner)) {
      map.get(owner)!.push({
        ...base,
        kind: "house",
        unitId: null,
        label: (b.name || "").replace(/buildings?/i, "House").trim() || b.name,
      });
    }
    for (const f of b.floors || []) {
      for (const u of f.units || []) {
        const cid = u.customerInfo?.customerId ? String(u.customerInfo.customerId) : null;
        if (cid && idSet.has(cid)) {
          map.get(cid)!.push({ ...base, kind: "flat", unitId: String(u._id), label: `Flat ${u.unitNumber}` });
        }
      }
    }
  }
  return map;
};

export const GET = async (req: NextRequest) => {
  let session: Session;
  try {
    session = await checkValidClient(req, ["user", "superadmin"]);
  } catch (error) {
    return errorResponse(error instanceof Error ? error.message : "Unauthorized", authStatus(error));
  }
  if (session.kind === "user" && !LINKER_USER_TYPES.includes(session.userType)) {
    return errorResponse("Only the owner or an admin can manage customers.", 403);
  }
  const clientId = builderOf(session, req);
  if (!clientId || !isValidObjectId(clientId)) {
    return errorResponse("Builder account not found for this login.", 400);
  }

  try {
    await connect();
    const { searchParams } = new URL(req.url);
    const customerId = searchParams.get("customerId");

    // ---- one customer, from a scanned QR ----
    if (customerId !== null) {
      const mobile = normalizePhone(searchParams.get("mobile"));
      if (!isValidObjectId(customerId) || mobile.length !== 10) {
        return errorResponse("This QR code isn't a customer code.", 400);
      }
      const customer = (await Customer.findById(customerId)
        .select("firstName lastName email phoneNumber clientId verified createdAt")
        .lean()) as any;
      if (!customer || normalizePhone(customer.phoneNumber) !== mobile) {
        return errorResponse("No customer matches this QR code. Ask the buyer to refresh it, or add them by hand.", 404);
      }
      if (String(customer.clientId) !== clientId) {
        return errorResponse("This customer is registered with another builder, so you can't add them.", 409);
      }
      const homes = await homesByCustomer([String(customer._id)]);
      return successResponse(
        { ...publicCustomer(customer), homes: homes.get(String(customer._id)) || [] },
        "Customer found"
      );
    }

    // ---- everyone ----
    const customers = (await Customer.find({ clientId })
      .select("firstName lastName email phoneNumber verified createdAt")
      .sort({ createdAt: -1 })
      .limit(500)
      .lean()) as any[];
    const homes = await homesByCustomer(customers.map((c) => String(c._id)));

    return successResponse(
      customers.map((c) => ({ ...publicCustomer(c), homes: homes.get(String(c._id)) || [] })),
      `${customers.length} customer(s)`
    );
  } catch (error: unknown) {
    logger.error("GET /api/customer/directory error", {
      error: error instanceof Error ? error.message : String(error),
    });
    return errorResponse("Failed to load customers", 500, error);
  }
};
