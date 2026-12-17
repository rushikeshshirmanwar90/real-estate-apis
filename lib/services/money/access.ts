// Who may see and do what in the payments APIs (plan section 4, "Who can do what").
//
//   owner, admin            every site, vendors and contractors, every action
//   active partner          their own sites only: vendors and contractors, can record payments there
//   manageContractors staff contractors only (D4): see and pay them, never vendors, never their own contract
//   a contractor            his own account only, can't do anything
//   other staff, a shop     nothing here
//
// The routes ask `moneyAccess` once, and use its filters so a list can never hold more than the
// caller may see. Amounts are always whole paise.
import { Types } from "mongoose";
import type { NextResponse } from "next/server";
import { clientAccessError, type Session } from "@/lib/auth/session";
import { isOwnerOrAdmin, staffPermissions, MANAGE_CONTRACTORS, isContractorStaff } from "@/lib/auth/contractorAccess";
import { getActivePartnerProjectIdsForStaff } from "@/lib/services/partnershipService";
import { errorResponse } from "@/lib/utils/api-response";
import { Payee, type PayeeType } from "@/lib/models/Xsite/Payee";
import type { MoneyActor } from "./index";

export type Sites = "all" | string[];

/** One slice of what a caller sees: payees of one kind, over some sites */
export interface AccessPart {
  type: PayeeType;
  sites: Sites;
  /** A contractor: only the payee made for this staff member */
  ownStaffId?: string;
}

export interface MoneyAccess {
  admin: boolean;
  /** Owner, admin or partner: may record payments in general (manageContractors: contractors only) */
  parts: AccessPart[];
  actor: MoneyActor;
  /** A contractor looking at his own account: reads only, no overview */
  ownOnly: boolean;
}

export const NO_MONEY_ACCESS = "You are not allowed to see payments.";

/** The kinds of caller that can ever use these routes: checked before any record is looked at */
export function basicDenied(session: Session): NextResponse | null {
  if (session.kind === "superadmin") return null;
  if (session.kind === "user" && (isOwnerOrAdmin(session) || (session.userType === "staff" && session.userId))) return null;
  return errorResponse(NO_MONEY_ACCESS, 403);
}

export async function moneyAccess(
  session: Session,
  clientId: unknown
): Promise<{ access: MoneyAccess; denied?: undefined } | { access?: undefined; denied: NextResponse }> {
  const wrong = basicDenied(session);
  if (wrong) return { denied: wrong };
  const clientDenied = clientAccessError(session, clientId);
  if (clientDenied) return { denied: clientDenied };

  if (isOwnerOrAdmin(session)) {
    const id = session.kind === "user" ? session.userId : null;
    return {
      access: {
        admin: true,
        parts: [{ type: "vendor", sites: "all" }, { type: "contractor", sites: "all" }],
        actor: { id: id ?? String(clientId), role: session.kind === "user" && session.userType === "clients" ? "owner" : "admin" },
        ownOnly: false,
      },
    };
  }

  const staffId = (session as Extract<Session, { kind: "user" }>).userId as string;
  const [permissions, partnerSites, isContractor] = await Promise.all([
    staffPermissions(staffId),
    getActivePartnerProjectIdsForStaff(staffId),
    isContractorStaff(staffId),
  ]);
  const manages = permissions.includes(MANAGE_CONTRACTORS);
  const sites = partnerSites.map(String);
  const parts: AccessPart[] = [];
  if (sites.length > 0) parts.push({ type: "vendor", sites });
  if (manages) parts.push({ type: "contractor", sites: "all" });
  else if (sites.length > 0) parts.push({ type: "contractor", sites });
  const actor: MoneyActor = {
    id: staffId,
    staffId,
    role: sites.length > 0 ? "partner" : manages ? "staff" : isContractor ? "contractor" : "staff",
    siteIds: sites,
    manageContractors: manages,
  };
  if (parts.length === 0) {
    if (!isContractor) return { denied: errorResponse(NO_MONEY_ACCESS, 403) };
    return { access: { admin: false, parts: [{ type: "contractor", sites: "all", ownStaffId: staffId }], actor, ownOnly: true } };
  }
  return { access: { admin: false, parts, actor, ownOnly: false } };
}

// ─── Filters: a list holds only what the caller may see ─────────────────────

const oid = (v: unknown) => new Types.ObjectId(String(v));

/** Payees the caller may see (type, and for a contractor only himself). Merged-away payees are left out */
export const payeeFilterOf = (access: MoneyAccess, clientId: unknown, type?: PayeeType): Record<string, unknown> => {
  const parts = access.parts.filter((p) => !type || p.type === type);
  if (parts.length === 0) return { _id: { $in: [] } };
  return {
    clientId: oid(clientId),
    mergedInto: null,
    $or: parts.map((p) => ({ type: p.type, ...(p.ownStaffId ? { staffId: oid(p.ownStaffId) } : {}) })),
  };
};

/** The part that applies to a payee of this kind, or undefined when the caller may not see it */
export const partFor = (access: MoneyAccess, payee: { type: PayeeType; staffId?: unknown }): AccessPart | undefined =>
  access.parts.find((p) => p.type === payee.type && (!p.ownStaffId || String(payee.staffId ?? "") === p.ownStaffId));

/** Payee ids by part, so a bill or payment filter can be built from them */
export async function partIds(access: MoneyAccess, clientId: unknown): Promise<Array<{ part: AccessPart; ids: Types.ObjectId[] }>> {
  return Promise.all(
    access.parts.map(async (part) => {
      const rows = (await Payee.find({
        clientId: oid(clientId),
        type: part.type,
        ...(part.ownStaffId ? { staffId: oid(part.ownStaffId) } : {}),
      })
        .select("_id")
        .lean()) as Array<{ _id: Types.ObjectId }>;
      return { part, ids: rows.map((r) => r._id) };
    })
  );
}

const sitesIn = (sites: string[]) => sites.map(oid);

/** A bill filter that matches only bills the caller may see */
export const billScope = (slices: Array<{ part: AccessPart; ids: Types.ObjectId[] }>): Record<string, unknown> => {
  const or = slices.map(({ part, ids }) => ({
    payeeId: { $in: ids },
    ...(part.sites === "all" ? {} : { projectId: { $in: sitesIn(part.sites) } }),
  }));
  return or.length ? { $or: or } : { _id: { $in: [] } };
};

/** A payment filter: payments to payees the caller may see, on sites the caller may see (a part of a payment on a site counts) */
export const paymentScope = (slices: Array<{ part: AccessPart; ids: Types.ObjectId[] }>): Record<string, unknown> => {
  const or = slices.map(({ part, ids }) => ({
    payeeId: { $in: ids },
    ...(part.sites === "all"
      ? {}
      : { $or: [{ "allocations.projectId": { $in: sitesIn(part.sites) } }, { advanceProjectId: { $in: sitesIn(part.sites) } }] }),
  }));
  return or.length ? { $or: or } : { _id: { $in: [] } };
};

/** What of a payment the caller may see: the whole, or the parts on their sites */
export function visibleAmount(
  part: AccessPart | undefined,
  payment: { amount: number; allocations: Array<{ projectId?: unknown; amount: number }>; advanceProjectId?: unknown }
): number {
  if (!part) return 0;
  if (part.sites === "all") return payment.amount;
  const mine = new Set(part.sites);
  const allocated = payment.allocations.reduce((s, a) => s + a.amount, 0);
  const onSites = payment.allocations.filter((a) => mine.has(String(a.projectId))).reduce((s, a) => s + a.amount, 0);
  return onSites + (payment.advanceProjectId && mine.has(String(payment.advanceProjectId)) ? payment.amount - allocated : 0);
}
