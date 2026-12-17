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
const { Staff } = staffModels as unknown as { Staff: Model<{ permissions?: string[] }> };
const { Contractor } = contractorModels as unknown as { Contractor: Model<{ staffId: Types.ObjectId }> };

export const MANAGE_CONTRACTORS = "manageContractors";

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

/**
 * How much of each contract the caller sees in GET /api/contractor:
 * - full:   the owner, admins, staff with manageContractors, partners on that
 *           site, and anyone for their own contract
 * - hidden: a contractor sees only his own contracts
 * - names:  other staff get names and work type, no amounts
 */
export async function contractViewer(
  session: Session
): Promise<(contract: { projectId?: unknown; staffId?: unknown }) => ContractView> {
  if (isOwnerOrAdmin(session)) return () => "full";
  if (!isStaff(session)) return () => "names";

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
    if (staffId === me) return "full";
    if (manages || partnerOn.has(String(contract.projectId))) return "full";
    return isContractor ? "hidden" : "names";
  };
}

/** The fields of a contract other staff may see: names and work type, no amounts */
const NAME_FIELDS = ["_id", "projectId", "sectionId", "staffId", "contractType", "paymentSchedule", "status", "createdAt", "updatedAt"];
export const namesOnly = (contract: Record<string, unknown>) =>
  Object.fromEntries(NAME_FIELDS.filter((f) => f in contract).map((f) => [f, contract[f]]));

/**
 * Staff may not give or take away `manageContractors` (Step 4): only the owner
 * or an admin. `update` is the staff record's new values as the request sent
 * them. A staff request that gives it is refused; one that leaves it out of a
 * permission list keeps it (old app screens don't know it). Other permissions
 * are left as they are today. Returns the refusal, or the values to save.
 */
export function manageContractorsGrant(
  session: Session,
  current: string[] | undefined,
  update: Record<string, unknown>
): { error: NextResponse } | { update: Record<string, unknown> } {
  if (isOwnerOrAdmin(session)) return { update };
  const refused = { error: errorResponse("Only the owner or an admin can allow someone to manage contractors.", 403) };
  // One entry of the list set on its own ("permissions.0") can't be checked as a whole
  if (Object.keys(update).some((k) => k.startsWith("permissions."))) return refused;
  if (!("permissions" in update)) return { update };

  const requested = update.permissions;
  const list: unknown[] = Array.isArray(requested) ? requested : requested === undefined || requested === null ? [] : [requested];
  const had = (current ?? []).includes(MANAGE_CONTRACTORS);
  const wants = list.includes(MANAGE_CONTRACTORS);
  if (wants && !had) return refused;
  if (had && !wants) return { update: { ...update, permissions: [...list, MANAGE_CONTRACTORS] } };
  return { update };
}
