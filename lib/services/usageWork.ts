// "What work is this for?" on a material usage (payments plan, Step 19). The work is only a label:
// it never changes stock, a bill or what a contractor is paid. The server fills in the names itself.
import { Types, type Model } from "mongoose";
import connect from "@/lib/db";
import * as contractorModels from "@/lib/models/Xsite/Contractor";
import * as staffModels from "@/lib/models/users/Staff";

const { Contractor } = contractorModels as unknown as { Contractor: Model<Record<string, unknown>> };
const { Staff } = staffModels as unknown as { Staff: Model<Record<string, unknown>> };

export const OTHER_WORK_MAX = 60;

export interface UsageWork {
  type: "contract" | "other";
  contractId?: string;
  workItemId?: string;
  name: string;
  contractorName?: string;
}

export interface WorkChoice {
  contractId: string;
  workItemId?: string;
  name: string;
  contractorName: string;
}

interface ContractRow {
  _id: Types.ObjectId;
  projectId: Types.ObjectId;
  staffId: Types.ObjectId;
  contractType?: string;
  sectionId?: string;
  sectionIds?: string[];
  status?: string;
  workItems?: Array<{ _id: Types.ObjectId; name: string; isActive?: boolean }>;
}

/** "plaster" and "Plaster " are one work in reports */
export const workKey = (name: string): string => name.trim().replace(/\s+/g, " ").toLowerCase();

/** Typed work: trimmed, one space between words, at most 60 letters */
export const cleanOtherName = (v: unknown): string => String(v ?? "").trim().replace(/\s+/g, " ").slice(0, OTHER_WORK_MAX).trim();

const nameOf = (s: Record<string, unknown> | null | undefined): string =>
  [s?.firstName, s?.lastName].filter(Boolean).join(" ") || "Contractor";

const staffNames = async (ids: unknown[]): Promise<Map<string, string>> => {
  const rows = (await Staff.find({ _id: { $in: ids.map((i) => new Types.ObjectId(String(i))) } }).select("firstName lastName").lean()) as Array<Record<string, unknown>>;
  return new Map(rows.map((r) => [String(r._id), nameOf(r)]));
};

/** A contract is for a section when it names it (either id, `sectionIds` or the old `sectionId`), or for the whole project when it names none */
const forSections = (c: ContractRow, ids: string[] | null): boolean => {
  const named = [...(c.sectionIds ?? []), ...(c.sectionId ? [c.sectionId] : [])].map(String);
  if (named.length === 0) return true;
  return ids === null ? true : named.some((n) => ids.includes(n));
};

/**
 * The works a usage can be for: each active contract by its work type. Names only, never a rate or an amount.
 * `own` (a contractor's login) limits the list to his own contracts.
 */
export async function worksForSection(projectId: string, sectionIds: string[] | null, own?: string): Promise<WorkChoice[]> {
  await connect();
  const filter: Record<string, unknown> = { projectId: new Types.ObjectId(projectId), status: { $ne: "completed" } };
  if (own) filter.staffId = new Types.ObjectId(own);
  const contracts = ((await Contractor.find(filter).select("projectId staffId contractType sectionId sectionIds status workItems").lean()) as unknown as ContractRow[])
    .filter((c) => forSections(c, sectionIds));
  const names = await staffNames(contracts.map((c) => c.staffId));
  const out: WorkChoice[] = [];
  for (const c of contracts) {
    const contractorName = names.get(String(c.staffId)) ?? "Contractor";
    const items = c.workItems ?? [];
    // One choice for each contract, named by its work type (not by the items it has rates for).
    // A contract whose works were all dropped has nothing to pick.
    if (items.length && !items.some((w) => w.isActive !== false)) continue;
    out.push({ contractId: String(c._id), name: c.contractType || "Contract", contractorName });
  }
  return out;
}

/**
 * Turns what the app sent into the saved label, or says why not.
 * `dropped`: a contract work was chosen but is gone or isn't on this project: save the usage without it.
 */
export async function resolveWork(projectId: string, input: unknown): Promise<{ work?: UsageWork; dropped?: boolean }> {
  if (!input || typeof input !== "object") return {};
  const w = input as Record<string, unknown>;
  if (w.type === "other") {
    const name = cleanOtherName(w.name);
    return name ? { work: { type: "other", name } } : {};
  }
  if (w.type !== "contract" || !Types.ObjectId.isValid(String(w.contractId))) return { dropped: true };
  await connect();
  const c = (await Contractor.findOne({ _id: new Types.ObjectId(String(w.contractId)), projectId: new Types.ObjectId(projectId), status: { $ne: "completed" } })
    .select("staffId contractType workItems").lean()) as unknown as ContractRow | null;
  if (!c) return { dropped: true };
  const contractorName = (await staffNames([c.staffId])).get(String(c.staffId)) ?? "Contractor";
  if (w.workItemId === undefined || w.workItemId === null || w.workItemId === "") {
    const items = c.workItems ?? [];
    if (items.length && !items.some((i) => i.isActive !== false)) return { dropped: true };
    return { work: { type: "contract", contractId: String(c._id), name: c.contractType || "Contract", contractorName } };
  }
  const item = (c.workItems ?? []).find((i) => String(i._id) === String(w.workItemId) && i.isActive !== false);
  if (!item) return { dropped: true };
  return { work: { type: "contract", contractId: String(c._id), workItemId: String(item._id), name: item.name, contractorName } };
}
