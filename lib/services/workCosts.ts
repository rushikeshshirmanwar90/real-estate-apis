// Insights: a project's contractor works (contract types such as "Finishing Works") and what each one cost.
// Read only; every amount is whole paise, except the labor entries, which are sent as they are saved.
//
// Nothing is counted twice:
// - a contract with works costs its approved work bills, less discounts, plus labor amounts logged before it had
//   rates; opening bills of migrated contracts are left out, because those labor entries carry that money;
// - a contract without works costs its logged labor, never below what was paid (as Cost Summary);
// - a labor entry counts once: under its contractor, else under its category's work, else outside any work.
import { Types, type Model } from "mongoose";
import connect from "@/lib/db";
import { Projects } from "@/lib/models/Project";
import { Bill } from "@/lib/models/Xsite/Bill";
import { Equipment } from "@/lib/models/Xsite/Equipment";
import { OtherCost } from "@/lib/models/Xsite/OtherCost";
import { MiniSection } from "@/lib/models/Xsite/mini-section";
import * as contractorModels from "@/lib/models/Xsite/Contractor";
import * as staffModels from "@/lib/models/users/Staff";
import { laborCategoryOf } from "@/lib/services/contractorLabor";
import { contractSummary } from "@/lib/services/contractWork";
import { workKey } from "@/lib/services/usageWork";
import { withoutUsedUp } from "@/lib/services/materialStock";

const { Contractor } = contractorModels as unknown as { Contractor: Model<Record<string, unknown>> };
const { Staff } = staffModels as unknown as { Staff: Model<Record<string, unknown>> };
const Areas = MiniSection as unknown as Model<Record<string, unknown>>;

interface Usage {
  name?: string; unit?: string; qnt?: number; perUnitCost?: number; cost?: number; totalCost?: number;
  miniSectionId?: string; addedAt?: Date; createdAt?: Date;
  work?: { name?: string; contractId?: string } | null;
}
interface Payment { amount?: number; paymentDate?: Date; paymentType?: string }
interface ContractRow {
  _id: Types.ObjectId; staffId: Types.ObjectId; contractType?: string; totalAmount?: number; usedAmount?: number; totalPaid?: number;
  workItems?: unknown[]; payments?: Payment[];
}
interface BillRow {
  _id: Types.ObjectId; contractId: Types.ObjectId; status: string; sourceKey?: string; billDate?: Date;
  total: number; discount?: number; held?: number; paid?: number; items?: Array<{ name: string; amount: number }>;
}
interface Labor {
  _id?: unknown; type?: string; category?: string; skillLevel?: string; count?: number; perLaborCost?: number; totalCost?: number;
  miniSectionId?: string; miniSectionName?: string; description?: string; addedAt?: Date; createdAt?: Date; addedBy?: unknown; status?: string;
}

const paise = (rupees: unknown) => Math.round((Number(rupees) || 0) * 100);
const total = <T>(list: T[], f: (x: T) => number) => list.reduce((s, x) => s + f(x), 0);
const labourPaise = (list: Labor[]) => total(list, (l) => paise(l.totalCost));
const iso = (d?: Date) => (d ? new Date(d).toISOString() : null);
const BILL_STATUS: Record<string, string> = { submitted: "waiting", open: "approved", paid: "paid", rejected: "rejected" };
const isOpening = (b: BillRow) => !!b.sourceKey?.startsWith("migrate:");

/** Quantity × rate, totalCost only when there is no rate: the app's rule (utils/materialCost.ts) */
const costOf = (m: Usage) => {
  const rate = Number(m.perUnitCost ?? m.cost) || 0;
  return paise(rate > 0 ? (Number(m.qnt) || 0) * rate : m.totalCost);
};

/** Usage rows added up by material, the biggest cost first */
const byMaterial = (rows: Usage[]) => {
  const out = new Map<string, { name: string; unit: string; qty: number; cost: number; rows: Usage[] }>();
  for (const u of rows) {
    const key = `${workKey(u.name ?? "")}|${u.unit ?? ""}`;
    const line = out.get(key) ?? { name: u.name ?? "Material", unit: u.unit ?? "", qty: 0, cost: 0, rows: [] };
    line.qty = Math.round((line.qty + (Number(u.qnt) || 0)) * 100) / 100;
    line.cost += costOf(u);
    line.rows.push(u);
    out.set(key, line);
  }
  return [...out.values()].sort((a, b) => b.cost - a.cost);
};

const entryOf = (amountHidden: boolean, areaName: Map<string, string>) => (l: Labor) => ({
  _id: String(l._id), type: l.type ?? "", category: l.category ?? "", skillLevel: l.skillLevel, count: l.count ?? 0,
  perLaborCost: l.perLaborCost ?? 0, totalCost: l.totalCost ?? 0, miniSectionId: l.miniSectionId, miniSectionName: areaName.get(l.miniSectionId ?? "") ?? l.miniSectionName,
  description: l.description, addedAt: iso(l.addedAt ?? l.createdAt), amountHidden,
});

/** Reads the project once and sorts every rupee into a work, or into the money outside any work */
async function load(projectId: string) {
  await connect();
  const id = new Types.ObjectId(projectId);
  const project = (await Projects.findById(id).select("MaterialUsed MaterialAvailable Labors").lean()) as unknown as
    | { MaterialUsed?: Usage[]; MaterialAvailable?: Usage[]; Labors?: Labor[] }
    | null;
  if (!project) return null;

  const [contracts, bills, equipment, otherCosts] = await Promise.all([
    Contractor.find({ projectId: id }).select("staffId contractType totalAmount usedAmount totalPaid payments workItems").sort({ _id: 1 }).lean() as unknown as Promise<ContractRow[]>,
    Bill.find({ projectId: id, kind: "work", status: { $ne: "void" } }).select("contractId status sourceKey billDate total discount held paid items").sort({ billDate: -1 }).lean() as unknown as Promise<BillRow[]>,
    Equipment.find({ projectId: id, status: "active" }).select("totalCost").lean(),
    OtherCost.find({ projectId: id, status: { $ne: "cancelled" } }).select("amount").lean(),
  ]);
  const staff = (await Staff.find({ _id: { $in: contracts.map((c) => c.staffId) } }).select("firstName lastName").lean()) as Array<Record<string, unknown>>;
  const names = new Map(staff.map((s) => [String(s._id), [s.firstName, s.lastName].filter(Boolean).join(" ")]));
  const used = project.MaterialUsed ?? [];
  const hasRates = (c: ContractRow) => (c.workItems?.length ?? 0) > 0;
  const typeOf = (c: ContractRow) => (c.contractType || "Contract").trim();
  const categoryOf = (c: ContractRow) => laborCategoryOf(c.contractType ?? "").toLowerCase();

  // A contractor's own entries: first the contract of that category, then (with rates) whatever else they logged
  let labour = (project.Labors ?? []).filter((l) => l.status !== "cancelled");
  const entries = new Map<string, Labor[]>(contracts.map((c) => [String(c._id), []]));
  const claim = (c: ContractRow, anyCategory: boolean) => {
    const mine = (l: Labor) => String(l.addedBy) === String(c.staffId) && (anyCategory || String(l.category).toLowerCase() === categoryOf(c));
    entries.get(String(c._id))!.push(...labour.filter(mine));
    labour = labour.filter((l) => !mine(l));
  };
  const oldContracts = contracts.filter((c) => !hasRates(c));
  oldContracts.forEach((c) => claim(c, false));
  contracts.filter(hasRates).forEach((c) => claim(c, false));
  contracts.filter(hasRates).forEach((c) => claim(c, true));

  // Two old contracts of one person and kind share the same entries: their logged labour counts once
  const counted = new Set<string>();
  const oldLogged = new Map<string, number>();
  for (const c of oldContracts) {
    const key = `${c.staffId}|${categoryOf(c)}`;
    oldLogged.set(String(c._id), counted.has(key) ? 0 : paise(c.usedAmount));
    counted.add(key);
  }

  const contractors = contracts.map((c) => {
    const contractId = String(c._id);
    const own = bills.filter((b) => String(b.contractId) === contractId);
    const logged = hasRates(c) ? labourPaise(entries.get(contractId)!) : oldLogged.get(contractId)!;
    const billed = total(
      own.filter((b) => (b.status === "open" || b.status === "paid") && !isOpening(b)),
      (b) => b.total - (b.discount ?? 0)
    );
    return {
      row: c,
      contractId,
      key: workKey(typeOf(c)),
      work: typeOf(c),
      name: names.get(String(c.staffId)) || "Contractor",
      hasRates: hasRates(c),
      labour: logged,
      cost: hasRates(c) ? billed + logged : Math.max(logged, paise(c.totalPaid)),
      bills: hasRates(c) ? own : [],
      attendance: entries.get(contractId)!,
    };
  });

  // The works: one for each contract type, however many contractors have it
  const contractWork = new Map(contractors.map((c) => [c.contractId, c.key]));
  const works = [...new Set(contractors.map((c) => c.key))].map((key) => ({
    key,
    name: contractors.find((c) => c.key === key)!.work,
    contractors: contractors.filter((c) => c.key === key),
    used: used.filter((u) => u.work?.contractId && contractWork.get(u.work.contractId) === key),
    team: [] as Labor[],
  }));
  // The team's own entries go to their category's work; a contractor's entry outside their contracts stays outside
  const contractorStaff = new Set(contracts.map((c) => String(c.staffId)));
  const loose = labour.filter((l) => {
    const work = contractorStaff.has(String(l.addedBy)) ? undefined : works.find((w) => w.key === workKey(l.category ?? ""));
    work?.team.push(l);
    return !work;
  });

  const summed = works.map((w) => {
    const material = total(w.used, costOf);
    const contractorCost = total(w.contractors, (c) => c.cost);
    const teamLabour = labourPaise(w.team);
    return { ...w, material, contractorCost, teamLabour, total: material + contractorCost + teamLabour };
  });
  const noWork = used.filter((u) => !(u.work?.contractId && contractWork.has(u.work.contractId)));
  const rest = {
    noWork: { total: total(noWork, costOf), materials: byMaterial(noWork).map(({ name, unit, qty, cost }) => ({ name, unit, qty, cost })) },
    stock: total(withoutUsedUp(project.MaterialAvailable as never) as unknown as Usage[], costOf),
    equipment: total(equipment as Array<{ totalCost?: number }>, (e) => paise(e.totalCost)),
    otherCost: total(otherCosts as Array<{ amount?: number }>, (o) => paise(o.amount)),
    labour: labourPaise(loose),
  };
  const restTotal = rest.noWork.total + rest.stock + rest.equipment + rest.otherCost + rest.labour;
  return { works: summed.sort((a, b) => b.total - a.total), rest: { ...rest, total: restTotal } };
}

/** The list: every work a contractor has on the project, and the money outside them */
export async function workCosts(projectId: string) {
  const data = await load(projectId);
  if (!data) return null;
  const { works, rest } = data;
  return {
    total: total(works, (w) => w.total) + rest.total,
    works: works.map((w) => ({
      key: w.key, name: w.name, contractors: [...new Set(w.contractors.map((c) => c.name))],
      material: w.material, contractorCost: w.contractorCost, teamLabour: w.teamLabour, total: w.total,
    })),
    rest,
  };
}

/** One work: its material, each contractor's bills, payments and attendance, and the team's labor on it */
export async function workDetail(projectId: string, work: string) {
  const data = await load(projectId);
  const found = data?.works.find((w) => w.key === workKey(work));
  if (!found) return null;

  const inWork = [...found.used, ...found.team, ...found.contractors.flatMap((c) => c.attendance)];
  const areaIds = [...new Set(inWork.map((x) => x.miniSectionId ?? ""))].filter((a) => Types.ObjectId.isValid(a));
  const areas = (await Areas.find({ _id: { $in: areaIds.map((a) => new Types.ObjectId(a)) } }).select("name").lean()) as Array<Record<string, unknown>>;
  const areaName = new Map(areas.map((a) => [String(a._id), String(a.name)]));

  const contractors = await Promise.all(
    found.contractors.map(async ({ row, contractId, name, hasRates, labour, cost, bills, attendance }) => {
      const summary = hasRates ? await contractSummary(row._id) : null;
      const paid = summary ? summary.paid : paise(row.totalPaid);
      return {
        contractId, name, hasRates, labour, cost, paid,
        contract: summary ? summary.contract : paise(row.totalAmount),
        approved: summary ? summary.approved : null,
        due: summary ? summary.dueNow : Math.max(0, labour - paid),
        waiting: summary?.waitingApproval ?? 0,
        advance: summary?.advance ?? 0,
        bills: bills.map((b) => ({
          id: String(b._id), date: iso(b.billDate), status: BILL_STATUS[b.status] ?? b.status, opening: isOpening(b),
          amount: b.total, discount: b.discount ?? 0,
          due: b.status === "open" ? b.total - (b.discount ?? 0) - (b.held ?? 0) - (b.paid ?? 0) : 0,
          items: (b.items ?? []).map((i) => ({ name: i.name, amount: i.amount })),
        })),
        // A contract with rates shows its money as bills; an old one has only its payments
        payments: hasRates ? [] : (row.payments ?? []).map((p) => ({ date: iso(p.paymentDate), amount: paise(p.amount), type: p.paymentType ?? "" })),
        attendance: attendance.map(entryOf(hasRates, areaName)),
      };
    })
  );

  return {
    key: found.key, name: found.name,
    material: found.material, contractorCost: found.contractorCost, teamLabour: found.teamLabour, total: found.total,
    materials: byMaterial(found.used).map(({ rows, ...line }) => ({
      ...line,
      uses: rows
        .map((u) => ({
          date: iso(u.addedAt ?? u.createdAt), area: areaName.get(u.miniSectionId ?? "") ?? null,
          // The item is said only when it adds something to the work's own name
          item: u.work?.name && workKey(u.work.name) !== found.key ? u.work.name : null, qty: Number(u.qnt) || 0, cost: costOf(u),
        }))
        .sort((a, b) => String(b.date).localeCompare(String(a.date))),
    })),
    contractors,
    teamAttendance: found.team.map(entryOf(false, areaName)),
  };
}
