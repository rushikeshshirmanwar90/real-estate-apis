// Who may assign, change, pay and see contractor contracts (payments plan,
// Step 4, decision D4). The server checks it on every call.
//
// - The owner and admins: every contract.
// - Active partners: contracts on their own partnered site.
// - Staff with `manageContractors`: every contract in the company. Off by
//   default; only the owner or an admin can give it.
// - Nobody may change or pay their own contract, even with the above.
// - The `contractor` permission never allows this: contractors get it
//   automatically, for their own Labors screen.
import { NextResponse } from "next/server";
import { Types, type Model } from "mongoose";
import { COMPANY_MANAGER_TYPES } from "@/lib/auth/companyOwner";
import type { Session } from "@/lib/auth/session";
import * as staffModels from "@/lib/models/users/Staff";
import * as contractorModels from "@/lib/models/Xsite/Contractor";
import { getActivePartnerProjectIdsForStaff, isStaffActivePartnerOnProject } from "@/lib/services/partnershipService";
import { errorResponse } from "@/lib/utils/api-response";

// The models are declared without types; only the fields read here are typed
const { Staff } = staffModels as unknown as { Staff: Model<{ permissions?: string[]; role?: string }> };
const { Contractor } = contractorModels as unknown as { Contractor: Model<{ staffId: Types.ObjectId }> };

export const MANAGE_CONTRACTORS = "manageContractors";

/** A staff member who holds a contract (a contractor) */
export const isContractorStaff = async (staffId: string): Promise<boolean> =>
  Types.ObjectId.isValid(staffId) && !!(await Contractor.exists({ staffId }));

/** The owner (Client), a company admin, or the super-admin panel */
export const isOwnerOrAdmin = (session: Session): boolean =>
  session.kind === "superadmin" || (session.kind === "user" && COMPANY_MANAGER_TYPES.includes(session.userType));

const isStaff = (session: Session): session is Extract<Session, { kind: "user" }> & { userId: string } =>
  session.kind === "user" && session.userType === "staff" && !!session.userId;

/** A staff member's permissions, [] when there is no such staff member */
export const staffPermissions = async (staffId: string): Promise<string[]> => {
  if (!Types.ObjectId.isValid(staffId)) return [];
  const staff = (await Staff.findById(staffId).select("permissions").lean()) as { permissions?: string[] } | null;
  return staff?.permissions ?? [];
};

export const OWN_CONTRACT_MESSAGE = "You can't change or pay your own contract. Ask the owner or an admin.";
const NO_ACCESS_MESSAGE = "Only the owner, an admin, a partner on this site or staff allowed to manage contractors can do this.";

/**
 * For assigning, changing, paying or deleting a contract on `projectId` held by
 * `contractStaffId`. Returns the 403 to send, or null when allowed. The company
 * itself is checked by the route as before.
 */
export async function contractChangeError(
  session: Session,
  projectId: unknown,
  contractStaffId: unknown
): Promise<NextResponse | null> {
  if (session.kind === "user" && contractStaffId && String(contractStaffId) === session.userId) {
    return errorResponse(OWN_CONTRACT_MESSAGE, 403);
  }
  if (isOwnerOrAdmin(session)) return null;
  if (!isStaff(session)) return errorResponse(NO_ACCESS_MESSAGE, 403);

  if ((await staffPermissions(session.userId)).includes(MANAGE_CONTRACTORS)) return null;
  if (projectId && (await isStaffActivePartnerOnProject(session.userId, String(projectId)))) return null;
  return errorResponse(NO_ACCESS_MESSAGE, 403);
}

export type ContractView = "full" | "names" | "hidden";
export interface ContractAccess {
  view: ContractView;
  /** May assign, change, pay and delete it (same rule as contractChangeError) */
  canManage: boolean;
}

/**
 * How much of each contract the caller sees in GET /api/contractor:
 * - full:   the owner, admins, staff with manageContractors, partners on that
 *           site, and anyone for their own contract
 * - hidden: a contractor sees only his own contracts
 * - names:  other staff get names and work type, no amounts
 */
export async function contractViewer(
  session: Session
): Promise<(contract: { projectId?: unknown; staffId?: unknown }) => ContractAccess> {
  if (isOwnerOrAdmin(session)) return () => ({ view: "full", canManage: true });
  if (!isStaff(session)) return () => ({ view: "names", canManage: false });

  const [permissions, partnerProjects, isContractor] = await Promise.all([
    staffPermissions(session.userId),
    getActivePartnerProjectIdsForStaff(session.userId),
    Contractor.exists({ staffId: session.userId }),
  ]);
  const manages = permissions.includes(MANAGE_CONTRACTORS);
  const partnerOn = new Set(partnerProjects.map(String));
  const me = session.userId;

  return (contract) => {
    const staffId = contract.staffId && typeof contract.staffId === "object" && "_id" in contract.staffId
      ? String((contract.staffId as { _id: unknown })._id)
      : String(contract.staffId ?? "");
    if (staffId === me) return { view: "full", canManage: false };
    if (manages || partnerOn.has(String(contract.projectId))) return { view: "full", canManage: true };
    return { view: isContractor ? "hidden" : "names", canManage: false };
  };
}

/** The fields of a contract other staff may see: names and work type, no amounts */
const NAME_FIELDS = ["_id", "projectId", "sectionId", "staffId", "contractType", "paymentSchedule", "status", "createdAt", "updatedAt"];
export const namesOnly = (contract: Record<string, unknown>) =>
  Object.fromEntries(NAME_FIELDS.filter((f) => f in contract).map((f) => [f, contract[f]]));

/** Staff fields only the owner or an admin may change: access and pay */
const PROTECTED_STAFF_FIELDS = ["permissions", "role", "assignedProjects", "clients"];

const sameValue = (field: string, current: unknown, next: unknown): boolean => {
  if (field === "permissions") {
    const a = new Set((Array.isArray(current) ? current : []).map(String));
    const b = new Set((Array.isArray(next) ? next : [next]).filter((v) => v !== undefined && v !== null).map(String));
    return a.size === b.size && [...a].every((v) => b.has(v));
  }
  if (field === "role") return String(current ?? "") === String(next ?? "");
  // assignedProjects and clients are never sent by the app; only an unchanged copy passes
  return JSON.stringify(current ?? null) === JSON.stringify(next ?? null);
};

/**
 * Only the owner or an admin changes a staff member's permissions, role,
 * projects (with their monthly pay) or companies, also their own (payments
 * plan, group A). Other profile fields are left as today, and a request that
 * sends the same values back passes: those values are then left out of the
 * update, so they can't undo a change the owner makes at the same moment.
 * `current` is the stored staff record, or null when creating one (then no
 * permissions may be set). Returns the 403, or the values to save.
 */
export function staffFieldsUpdate(
  session: Session,
  current: Record<string, unknown> | null,
  update: Record<string, unknown>
): { error: NextResponse } | { update: Record<string, unknown> } {
  if (isOwnerOrAdmin(session)) return { update };
  const refused = { error: errorResponse("Only the owner or an admin can change a staff member's permissions, role or projects.", 403) };
  if (current === null) {
    const permissions = update.permissions;
    const any = Array.isArray(permissions) ? permissions.length > 0 : permissions !== undefined && permissions !== null;
    return any || Object.keys(update).some((k) => k.startsWith("permissions.")) ? refused : { update };
  }
  const kept: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(update)) {
    const field = PROTECTED_STAFF_FIELDS.find((f) => key === f || key.startsWith(`${f}.`));
    if (!field) {
      kept[key] = value;
      continue;
    }
    // One entry set on its own ("permissions.0") can't be compared as a whole
    if (key !== field) return refused;
    if (!sameValue(field, current[field], value)) return refused;
  }
  return { update: kept };
}

/** The fields staffFieldsUpdate compares, as stored */
export const loadProtectedStaffFields = async (staffId: string): Promise<Record<string, unknown> | null> => {
  if (!Types.ObjectId.isValid(staffId)) return null;
  return (await Staff.findById(staffId).select(PROTECTED_STAFF_FIELDS.join(" ")).lean()) as Record<string, unknown> | null;
};

/**
 * Which payment promises the caller may see (payments plan, permission
 * table): the owner and admins all; active partners those on their site;
 * staff with manageContractors every contract's; a contractor his own
 * contract's; other staff none. Promises are amounts, so a row is shown whole
 * or not at all.
 */
export async function commitmentViewer(
  session: Session
): Promise<(row: { entityType?: unknown; entityId?: unknown; projectId?: unknown }) => boolean> {
  if (isOwnerOrAdmin(session)) return () => true;
  if (!isStaff(session)) return () => false;

  const [permissions, partnerProjects, ownContracts] = await Promise.all([
    staffPermissions(session.userId),
    getActivePartnerProjectIdsForStaff(session.userId),
    Contractor.find({ staffId: session.userId }).select("_id").lean(),
  ]);
  const manages = permissions.includes(MANAGE_CONTRACTORS);
  const partnerOn = new Set(partnerProjects.map(String));
  const own = new Set((ownContracts as { _id: unknown }[]).map((c) => String(c._id)));

  return (row) => {
    if (partnerOn.has(String(row.projectId))) return true;
    if (row.entityType !== "contractor") return false;
    return manages || own.has(String(row.entityId));
  };
}
