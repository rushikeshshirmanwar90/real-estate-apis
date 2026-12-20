// Labor logged by a contractor whose contract has works is attendance only: how many skilled and unskilled
// workers came. Its money comes from the approved work bills, so the entry carries no amount.
import { models, Types } from "mongoose";
import "@/lib/models/Xsite/Contractor";

const LABOR_CATEGORIES = [
  "Civil / Structural Works",
  "Electrical Works",
  "Plumbing & Sanitary Works",
  "Finishing Works",
  "Mechanical & HVAC Works",
  "Fire Fighting & Safety Works",
  "External & Infrastructure Works",
  "Waterproofing & Treatment Works",
  "Site Management & Support Staff",
  "Equipment Operators",
  "Security & Housekeeping",
  "RCC contractor",
  "Other Works",
];

export type ContractOfStaff = { contractType: string; workItems?: unknown[] };

/** The labor category a contract's entries are logged under; custom contract types use "Other Works" */
export const laborCategoryOf = (contractType: string) =>
  LABOR_CATEGORIES.some((c) => c.toLowerCase() === contractType.toLowerCase()) ? contractType : "Other Works";

/** Whether this contractor's entry in `category` carries no amount. `contracts`: the person's contracts on the project. */
export function isCountOnly(category: string | undefined, contracts: ContractOfStaff[]): boolean {
  const hasWorks = (c: ContractOfStaff) => (c.workItems?.length ?? 0) > 0;
  const wanted = category?.toLowerCase();
  const matching = contracts.filter((c) => [c.contractType, laborCategoryOf(c.contractType)].some((t) => t.toLowerCase() === wanted));
  const relevant = matching.length ? matching : contracts;
  return relevant.length > 0 && relevant.every(hasWorks);
}

/** Marks the entries of a labor list that were logged by a contractor with works, so screens show no amount */
export async function markCountOnly<T extends { addedBy?: unknown; category?: string; projectId?: unknown }>(
  entries: T[],
  projectId?: string | null
): Promise<(T & { amountHidden?: boolean })[]> {
  const idOf = (v: unknown) => String((v as { _id?: unknown } | null)?._id ?? v ?? "");
  const staffIds = [...new Set(entries.map((e) => idOf(e.addedBy)).filter((id) => Types.ObjectId.isValid(id)))];
  if (staffIds.length === 0) return entries;
  const contracts = (await models.Contractor.find({ staffId: { $in: staffIds } })
    .select("projectId staffId contractType workItems")
    .lean()) as unknown as (ContractOfStaff & { projectId: unknown; staffId: unknown })[];
  return entries.map((e) => {
    const project = idOf(e.projectId) || String(projectId ?? "");
    const own = contracts.filter((c) => String(c.staffId) === idOf(e.addedBy) && String(c.projectId) === project);
    return isCountOnly(e.category, own) ? { ...e, amountHidden: true } : e;
  });
}
