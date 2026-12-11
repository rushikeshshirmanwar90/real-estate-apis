// lib/services/customerUpdates.ts
// Shared logic for "Update to Customer" (customerlogin.md §3.4, §4.3): who may send, which
// buyers a building or house has, and what an update looks like to the staff app.
import { NextResponse } from "next/server";
import { Building } from "@/lib/models/Building";
import { Projects } from "@/lib/models/Project";
import { MiniSection } from "@/lib/models/Xsite/mini-section";
import { ConstructionTracker } from "@/lib/models/Xsite/construction-tracker";
import { Admin } from "@/lib/models/users/Admin";
import { Staff } from "@/lib/models/users/Staff";
import { Client } from "@/lib/models/super-admin/Client";
import { projectAccessError, type Session } from "@/lib/auth/session";
import { errorResponse } from "@/lib/utils/api-response";
import { isValidObjectId } from "@/lib/utils/validation";

/** Owner/admin login types (as opposed to staff) */
export const OWNER_USER_TYPES = ["admin", "clients", "users"];
/** Everyone on the builder's side may send updates: the owner, admins and all staff roles */
export const SENDER_USER_TYPES = [...OWNER_USER_TYPES, "staff"];

export interface SectionOwner {
  customerId: string;
  name: string;
  /** null for a house */
  unitId: string | null;
  unitNumber: string | null;
  floorId: string | null;
  floorNumber: number | null;
}

export interface SectionContext {
  building: any;
  project: any;
  clientId: string;
  kind: "building" | "house";
  /** "Tower A", or "House 4" for a row-house house */
  sectionName: string;
  owners: SectionOwner[];
}

const houseLabel = (name: string) => (name || "").replace(/buildings?/i, "House").trim() || name;

/** Linked buyers of a building's flats, or the owner of a house */
export const sectionOwners = (building: any): SectionOwner[] => {
  const owners: SectionOwner[] = [];
  if (building.rowHouseId && building.ownerInfo?.customerId) {
    owners.push({
      customerId: String(building.ownerInfo.customerId),
      name: building.ownerInfo.name || "House owner",
      unitId: null,
      unitNumber: null,
      floorId: null,
      floorNumber: null,
    });
  }
  for (const f of building.floors || []) {
    for (const u of f.units || []) {
      const cid = u.customerInfo?.customerId;
      if (!cid || !isValidObjectId(String(cid))) continue;
      owners.push({
        customerId: String(cid),
        name: u.customerInfo?.name || "Flat owner",
        unitId: String(u._id),
        unitNumber: u.unitNumber != null ? String(u.unitNumber) : null,
        floorId: String(f._id),
        floorNumber: typeof f.floorNumber === "number" ? f.floorNumber : null,
      });
    }
  }
  return owners;
};

/** Is this caller allowed to send/see customer updates at all (before the project check)? */
export const senderError = (session: Session): NextResponse | null => {
  if (session.kind === "partner") return errorResponse("Not available to partner apps", 403);
  if (session.kind === "user" && !SENDER_USER_TYPES.includes(session.userType)) {
    return errorResponse("Only the builder's team can send updates to customers.", 403);
  }
  return null;
};

/**
 * Loads a building/house and checks the caller works for its builder.
 * Returns the context, or an error response to send back.
 */
export const loadSectionContext = async (
  session: Session,
  sectionId: string | null,
): Promise<{ ctx: SectionContext } | { error: NextResponse }> => {
  const denied = senderError(session);
  if (denied) return { error: denied };
  if (!sectionId || !isValidObjectId(sectionId)) {
    return { error: errorResponse("A valid sectionId is required", 400) };
  }

  const building = (await Building.findById(sectionId)
    .select("name projectId clientId rowHouseId ownerInfo floors._id floors.floorNumber floors.units._id floors.units.unitNumber floors.units.customerInfo")
    .lean()) as any;
  if (!building) return { error: errorResponse("Building not found", 404) };
  if (!building.projectId) {
    return { error: errorResponse("This building isn't part of a project, so updates can't be sent for it.", 400) };
  }

  const accessError = await projectAccessError(session, building.projectId);
  if (accessError) return { error: accessError };

  const project = (await Projects.findById(building.projectId).select("name clientId").lean()) as any;
  if (!project) return { error: errorResponse("Project not found", 404) };

  const kind = building.rowHouseId ? "house" : "building";
  return {
    ctx: {
      building,
      project,
      clientId: String(project.clientId || building.clientId || ""),
      kind,
      sectionName: kind === "house" ? houseLabel(building.name) : building.name,
      owners: sectionOwners(building),
    },
  };
};

/** Display name and role for postedBy */
export const senderIdentity = async (
  session: Session,
): Promise<{ loginUserId: string; userId: string | null; name: string; role: string; email: string | null }> => {
  if (session.kind !== "user") {
    return { loginUserId: "superadmin", userId: null, name: "Builder", role: "admin", email: null };
  }
  let name = "";
  if (session.userType === "staff") {
    const s = (await Staff.findOne({ email: session.email }).select("firstName lastName").lean()) as any;
    name = [s?.firstName, s?.lastName].filter(Boolean).join(" ");
  } else {
    const a = (await Admin.findOne({ email: session.email }).select("firstName lastName").lean()) as any;
    name = [a?.firstName, a?.lastName].filter(Boolean).join(" ");
    if (!name) {
      const c = (await Client.findOne({ email: session.email }).select("name").lean()) as any;
      name = c?.name || "";
    }
  }
  return {
    loginUserId: session.loginUserId,
    userId: session.userId,
    name: name || session.email,
    role: session.userType === "staff" ? session.role || "staff" : "admin",
    email: session.email,
  };
};

/** Phase names from the building's trackers, in order, for the optional phase tag */
export const sectionPhaseNames = async (sectionId: string): Promise<string[]> => {
  const minis = (await MiniSection.find({ "mainSectionDetails.sectionId": sectionId }).select("_id").lean()) as any[];
  if (!minis.length) return [];
  const trackers = (await ConstructionTracker.find({ miniSectionId: { $in: minis.map((m) => String(m._id)) } })
    .select("phases.name phases.order")
    .lean()) as any[];
  const byName = new Map<string, number>();
  for (const t of trackers) {
    for (const p of t.phases || []) {
      if (p?.name && !byName.has(p.name)) byName.set(p.name, Number(p.order) || 0);
    }
  }
  return [...byName.entries()].sort((a, b) => a[1] - b[1]).map(([n]) => n);
};

/** The person who sent an update, or the owner/admin (and super-admin), may delete it */
export const canDeleteUpdate = (session: Session, u: any): boolean =>
  session.kind !== "user" ||
  OWNER_USER_TYPES.includes(session.userType) ||
  u.postedBy?.loginUserId === session.loginUserId;

/** How an update is returned to the staff app */
export const toStaffUpdate = (u: any, recipients?: Map<string, string>, session?: Session) => ({
  _id: String(u._id),
  projectId: String(u.projectId),
  projectName: u.projectName,
  sectionId: String(u.sectionId),
  sectionName: u.sectionName,
  sectionKind: u.sectionKind,
  audience: u.audience,
  unitId: u.unitId ? String(u.unitId) : null,
  unitNumber: u.unitNumber || null,
  recipientCount: (u.recipientCustomerIds || []).length,
  recipientNames: recipients
    ? (u.recipientCustomerIds || []).map((id: any) => recipients.get(String(id))).filter(Boolean)
    : [],
  title: u.title,
  message: u.message || "",
  images: (u.images || []).map((i: any) => ({ url: i.url, width: i.width ?? null, height: i.height ?? null })),
  phaseName: u.phaseName || null,
  postedBy: { name: u.postedBy?.name || "", role: u.postedBy?.role || "admin", loginUserId: u.postedBy?.loginUserId || null },
  createdAt: u.createdAt ? new Date(u.createdAt).toISOString() : null,
  canDelete: session ? canDeleteUpdate(session, u) : false,
});
