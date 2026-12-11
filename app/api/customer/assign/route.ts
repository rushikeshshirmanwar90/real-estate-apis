import { NextRequest } from "next/server";
import { Types, type ClientSession } from "mongoose";
import connect from "@/lib/db";
import { checkValidClient, authStatus, type Session } from "@/lib/auth";
import { clientAccessError, projectAccessError } from "@/lib/auth/session";
import { Building } from "@/lib/models/Building";
import { Projects } from "@/lib/models/Project";
import { Customer } from "@/lib/models/users/Customer";
import { LoginUser } from "@/lib/models/Xsite/LoginUsers";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { isValidEmail, isValidObjectId } from "@/lib/utils/validation";
import { normalizeEmail } from "@/lib/services/emailOtp";
import { withOptionalTransaction } from "@/lib/utils/transaction-helper";
import {
  invalidateBuildingCache,
  LINKER_USER_TYPES,
  normalizePhone,
  syncRowHouseBookedCount,
} from "@/lib/services/customerLinks";
import { logger } from "@/lib/utils/logger";

// /api/customer/assign — link a buyer's customer login to what they bought (customerlogin.md §3.3).
//   POST   { email, firstName, lastName, phoneNumber, buildingId, unitId? }
//          unitId  → an apartment flat (Building.floors[].units[])
//          no unit → a row-house house (a Building with rowHouseId)
//          Finds or creates the Customer + a password-less LoginUser; the buyer then signs in
//          to xsite with that email, verifies it by OTP and sets a password.
//   DELETE ?buildingId=&unitId=   unlink (the flat stays Booked with its contact details)
// Only the owner/admin of the builder (or super-admin) may link buyers; staff may not.

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Authenticates and checks the caller may manage this building's buyers.
// Returns the building and the builder's clientId, or an error response.
const authorize = async (req: NextRequest, buildingId: string | null) => {
  let session: Session;
  try {
    session = await checkValidClient(req, ["user", "superadmin"]);
  } catch (error) {
    return { error: errorResponse(error instanceof Error ? error.message : "Unauthorized", authStatus(error)) };
  }
  if (session.kind === "user" && !LINKER_USER_TYPES.includes(session.userType)) {
    return { error: errorResponse("Only the owner or an admin can link customers to flats and houses.", 403) };
  }
  if (!buildingId || !isValidObjectId(buildingId)) {
    return { error: errorResponse("A valid buildingId is required", 400) };
  }

  await connect();
  const building = (await Building.findById(buildingId).lean()) as any;
  if (!building) {
    return { error: errorResponse("Building not found", 404) };
  }

  const project = building.projectId
    ? ((await Projects.findById(building.projectId).select("clientId name").lean()) as any)
    : null;
  const builderClientId = String(building.clientId || project?.clientId || "");

  const denied = project
    ? await projectAccessError(session, project._id)
    : builderClientId
      ? clientAccessError(session, builderClientId)
      : session.kind === "user"
        ? errorResponse("This building isn't linked to a project, so buyers can't be linked to it.", 400)
        : null;
  if (denied) return { error: denied };

  return { session, building, project, builderClientId };
};

const findUnit = (building: any, unitId: string) => {
  for (const floor of building.floors || []) {
    const unit = (floor.units || []).find((u: any) => String(u._id) === unitId);
    if (unit) return { floor, unit };
  }
  return null;
};

const linkerName = (session: Session) =>
  session.kind === "user" ? session.email : session.kind === "superadmin" ? "Super admin" : "Partner";

export const POST = async (req: NextRequest) => {
  let body: any;
  try {
    body = await req.json();
  } catch {
    return errorResponse("Invalid request body", 400);
  }

  const auth = await authorize(req, body?.buildingId ?? null);
  if ("error" in auth) return auth.error;
  const { session, building, project, builderClientId } = auth;

  try {
    // ---- validate input ----
    const email = normalizeEmail(body.email);
    const firstName = typeof body.firstName === "string" ? body.firstName.trim() : "";
    const lastName = typeof body.lastName === "string" ? body.lastName.trim() : "";
    const phoneNumber = normalizePhone(body.phoneNumber);
    const unitId: string | null = body.unitId ? String(body.unitId) : null;

    if (!email || !isValidEmail(email)) return errorResponse("Enter a valid email address for the buyer.", 400);
    if (!firstName || !lastName) return errorResponse("Enter the buyer's first and last name.", 400);
    if (!/^\d{10}$/.test(phoneNumber)) return errorResponse("Enter a 10-digit mobile number for the buyer.", 400);
    if (!builderClientId || !isValidObjectId(builderClientId)) {
      return errorResponse("This building isn't linked to a builder account.", 400);
    }

    // ---- what is being linked ----
    let target: { kind: "flat"; floor: any; unit: any } | { kind: "house" };
    if (unitId) {
      if (!isValidObjectId(unitId)) return errorResponse("Invalid unitId", 400);
      const found = findUnit(building, unitId);
      if (!found) return errorResponse("Flat not found in this building", 404);
      target = { kind: "flat", ...found };
    } else if (building.rowHouseId) {
      target = { kind: "house" };
    } else {
      return errorResponse("Choose which flat in this building to link (unitId).", 400);
    }

    const currentOwnerId =
      target.kind === "flat" ? target.unit.customerInfo?.customerId : building.ownerInfo?.customerId;

    // ---- find the buyer's existing account, if any ----
    const existingCustomer = (await Customer.findOne({
      email: new RegExp(`^${escapeRegex(email)}$`, "i"),
    }).lean()) as any;

    if (existingCustomer && String(existingCustomer.clientId) !== builderClientId) {
      return errorResponse("This email belongs to a customer of another builder. Use a different email.", 409);
    }
    if (currentOwnerId && (!existingCustomer || String(currentOwnerId) !== String(existingCustomer._id))) {
      const what = target.kind === "flat" ? `Flat ${target.unit.unitNumber}` : building.name;
      return errorResponse(`${what} is already linked to another customer. Unlink them first.`, 409);
    }

    const loginUser = (await LoginUser.findOne({ email }).lean()) as any;
    if (loginUser && loginUser.userType !== "customer") {
      return errorResponse(
        "This email is already used by an xsite staff or admin login. Use the buyer's own email.",
        409
      );
    }
    if (!existingCustomer) {
      const phoneTaken = await Customer.exists({ phoneNumber });
      if (phoneTaken) {
        return errorResponse("This mobile number already belongs to another customer account.", 409);
      }
    }

    // Already linked to this same customer: nothing to do
    if (currentOwnerId && existingCustomer && String(currentOwnerId) === String(existingCustomer._id)) {
      return successResponse(
        {
          customer: {
            _id: String(existingCustomer._id),
            name: `${existingCustomer.firstName} ${existingCustomer.lastName}`,
            email: existingCustomer.email,
            phoneNumber: existingCustomer.phoneNumber,
            isNew: false,
          },
          kind: target.kind,
          alreadyLinked: true,
        },
        "Already linked to this customer"
      );
    }

    const assignedBy = linkerName(session);
    const now = new Date();

    const result = await withOptionalTransaction(async (txn?: ClientSession) => {
      const opts = txn ? { session: txn } : {};

      // ---- find or create the customer + their login ----
      let customer = existingCustomer;
      let isNew = false;
      if (!customer) {
        const [created] = await Customer.create(
          [{ firstName, lastName, email, phoneNumber, clientId: builderClientId, verified: false }],
          opts
        );
        customer = created.toObject();
        isNew = true;
      }
      if (!loginUser) {
        // No password: on first sign-in, findUser returns 201 and the app sends an OTP
        await LoginUser.create([{ email, userType: "customer" }], opts);
      }

      const customerId = new Types.ObjectId(String(customer._id));
      const contact = {
        name: `${customer.firstName} ${customer.lastName}`.trim(),
        phone: customer.phoneNumber,
        email: customer.email,
      };

      if (target.kind === "flat") {
        const { floor, unit } = target;
        const link = { customerId: String(customerId), ...contact, assignedBy };
        const set: Record<string, unknown> = {
          "floors.$[f].units.$[u].status": "Booked",
          "floors.$[f].units.$[u].sold": true,
        };
        if (unit.customerInfo && typeof unit.customerInfo === "object") {
          // Set field by field so existing pricing (originalPrice, finalPrice…) is kept
          for (const [key, value] of Object.entries(link)) {
            set[`floors.$[f].units.$[u].customerInfo.${key}`] = value;
          }
        } else {
          // customerInfo is null/missing (units route stores null): Mongo can't set inside null
          set["floors.$[f].units.$[u].customerInfo"] = link;
        }
        if (!unit.bookingDate) set["floors.$[f].units.$[u].bookingDate"] = now;

        // Booked counts with this flat now booked
        const floorBooked = (floor.units || []).filter(
          (u: any) => String(u._id) === String(unit._id) || u.status === "Booked"
        ).length;
        const buildingBooked = (building.floors || []).reduce(
          (sum: number, f: any) =>
            sum + (String(f._id) === String(floor._id) ? floorBooked : f.totalBookedUnits || 0),
          0
        );
        set["floors.$[f].totalBookedUnits"] = floorBooked;
        set.totalBookedUnits = buildingBooked;

        await Building.updateOne(
          { _id: building._id },
          { $set: set },
          { arrayFilters: [{ "f._id": floor._id }, { "u._id": unit._id }], ...opts }
        );
        await Customer.updateOne(
          { _id: customerId, "myFlats.unitId": { $ne: unit._id } },
          {
            $push: {
              myFlats: {
                buildingId: building._id,
                floorId: floor._id,
                unitId: unit._id,
                unitNumber: unit.unitNumber,
                assignedAt: now,
              },
            },
          },
          opts
        );
      } else {
        await Building.updateOne(
          { _id: building._id },
          { $set: { ownerInfo: { customerId, ...contact, assignedAt: now, assignedBy } } },
          opts
        );
        await Customer.updateOne(
          { _id: customerId, "myHouses.buildingId": { $ne: building._id } },
          {
            $push: {
              myHouses: {
                rowHouseId: building.rowHouseId,
                buildingId: building._id,
                houseName: building.name,
                assignedAt: now,
              },
            },
          },
          opts
        );
      }

      return { customer, isNew, hadLogin: !!loginUser };
    });

    if (target.kind === "house") {
      await syncRowHouseBookedCount(building.rowHouseId);
    }
    await invalidateBuildingCache(building);

    logger.info("Customer linked", {
      customerId: String(result.customer._id),
      buildingId: String(building._id),
      unitId: unitId ?? undefined,
      kind: target.kind,
      projectId: project ? String(project._id) : undefined,
      isNew: result.isNew,
    });

    return successResponse(
      {
        customer: {
          _id: String(result.customer._id),
          name: `${result.customer.firstName} ${result.customer.lastName}`,
          email: result.customer.email,
          phoneNumber: result.customer.phoneNumber,
          isNew: result.isNew,
          // false → they haven't set a password yet and will verify their email by OTP
          hasLogin: result.hadLogin,
        },
        kind: target.kind,
        buildingId: String(building._id),
        unitId: unitId ?? null,
        alreadyLinked: false,
      },
      target.kind === "flat"
        ? `Flat ${(target as any).unit.unitNumber} linked to ${result.customer.firstName}`
        : `${building.name} linked to ${result.customer.firstName}`,
      201
    );
  } catch (error: any) {
    if (error?.code === 11000) {
      return errorResponse("This email or mobile number already belongs to another account.", 409);
    }
    logger.error("POST /api/customer/assign error", {
      error: error instanceof Error ? error.message : String(error),
    });
    return errorResponse("Failed to link the customer", 500, error);
  }
};

export const DELETE = async (req: NextRequest) => {
  const { searchParams } = new URL(req.url);
  const auth = await authorize(req, searchParams.get("buildingId"));
  if ("error" in auth) return auth.error;
  const { building } = auth;

  try {
    const unitId = searchParams.get("unitId");

    if (unitId) {
      if (!isValidObjectId(unitId)) return errorResponse("Invalid unitId", 400);
      const found = findUnit(building, unitId);
      if (!found) return errorResponse("Flat not found in this building", 404);
      const customerId = found.unit.customerInfo?.customerId;
      if (!customerId) return successResponse({ unlinked: false }, "This flat isn't linked to a customer");

      // The flat stays Booked with its contact details; only the login link is removed,
      // so it can be re-linked (e.g. after correcting the email)
      await Building.updateOne(
        { _id: building._id },
        { $unset: { "floors.$[f].units.$[u].customerInfo.customerId": "" } },
        { arrayFilters: [{ "f._id": found.floor._id }, { "u._id": found.unit._id }] }
      );
      if (isValidObjectId(String(customerId))) {
        await Customer.updateOne({ _id: customerId }, { $pull: { myFlats: { unitId: found.unit._id } } });
      }
      await invalidateBuildingCache(building);
      logger.info("Customer unlinked from flat", { buildingId: String(building._id), unitId, customerId: String(customerId) });
      return successResponse({ unlinked: true }, `Flat ${found.unit.unitNumber} unlinked`);
    }

    if (!building.rowHouseId) {
      return errorResponse("unitId is required to unlink a flat", 400);
    }
    const customerId = building.ownerInfo?.customerId;
    if (!customerId) return successResponse({ unlinked: false }, "This house isn't linked to a customer");

    await Building.updateOne({ _id: building._id }, { $unset: { ownerInfo: "" } });
    await Customer.updateOne({ _id: customerId }, { $pull: { myHouses: { buildingId: building._id } } });
    await syncRowHouseBookedCount(building.rowHouseId);
    await invalidateBuildingCache(building);
    logger.info("Customer unlinked from house", { buildingId: String(building._id), customerId: String(customerId) });
    return successResponse({ unlinked: true }, `${building.name} unlinked`);
  } catch (error) {
    logger.error("DELETE /api/customer/assign error", {
      error: error instanceof Error ? error.message : String(error),
    });
    return errorResponse("Failed to unlink the customer", 500, error);
  }
};
