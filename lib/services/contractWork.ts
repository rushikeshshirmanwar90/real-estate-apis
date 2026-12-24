// Contract works and work bills (payments plan, Step 16): the quantity each work still has,
// sending and approving bills, changing works, final settlement.
// Money itself (bills, discounts, advances) is written only by lib/services/money.
import { Types, type Model } from "mongoose";
import connect from "@/lib/db";
import { Bill, type IBill, type IBillItem } from "@/lib/models/Xsite/Bill";
import * as contractorModels from "@/lib/models/Xsite/Contractor";
import { Projects } from "@/lib/models/Project";
import * as staffModels from "@/lib/models/users/Staff";
import { addDiscount, applyAdvances, approveWorkBill, createBill, MoneyError, rejectWorkBill, releaseHeld, type MoneyActor } from "@/lib/services/money";
import { ensurePayee, systemActor } from "@/lib/services/money/mirror";
import { approvedMessage, notifyBillSent, notifyContractor } from "@/lib/services/contractNotify";
import {
  amountOf, qtyForAmount, buildWorkItem, buildWorkItems, contractTotal, qtyOf, retentionOf, round2, workBillLines,
  ContractRateError, type BillLine, type WorkInput, type WorkItemData,
} from "@/lib/services/contractRates";

// The models are declared without types
const { Contractor } = contractorModels as unknown as { Contractor: Model<Record<string, unknown>> };
const { Staff } = staffModels as unknown as { Staff: Model<Record<string, unknown>> };

const oid = (v: unknown) => new Types.ObjectId(String(v));

export interface WorkItemDoc extends WorkItemData {
  _id: Types.ObjectId;
  billedQty: number;
  closedQty?: number;
  isActive: boolean;
  rateHistory: Array<{ oldRate?: number; newRate?: number; oldQty?: number; newQty?: number; reason?: string; at?: Date }>;
}
export interface ContractDoc {
  _id: Types.ObjectId;
  projectId: Types.ObjectId;
  staffId: Types.ObjectId;
  contractType: string;
  totalAmount: number;
  totalPaid?: number;
  retentionPercent?: number;
  status: string;
  workItems?: WorkItemDoc[];
}

/** ContractRateError → MoneyError, so the routes answer both the same way */
export const asMoneyError = (e: unknown): unknown => (e instanceof ContractRateError ? new MoneyError(e.status, e.message) : e);

export const contractClientId = async (projectId: unknown): Promise<Types.ObjectId> => {
  const project = (await Projects.findById(projectId).select("clientId").lean()) as { clientId?: unknown } | null;
  if (!project?.clientId) throw new MoneyError(404, "Project not found.");
  return oid(project.clientId);
};

export const contractPayee = async (contract: ContractDoc, clientId: Types.ObjectId): Promise<Types.ObjectId> => {
  const staff = (await Staff.findById(contract.staffId).select("firstName lastName").lean()) as { firstName?: string; lastName?: string } | null;
  const name = `${staff?.firstName ?? ""} ${staff?.lastName ?? ""}`.trim() || "Contractor";
  return ensurePayee(clientId, "contractor", name, { staffId: contract.staffId });
};

/** A contract has "rates" when it has more than the one fixed work an old app makes from a lump sum */
export const hasRates = (c: Pick<ContractDoc, "workItems">): boolean => {
  const works = (c.workItems ?? []).filter((w) => w.isActive !== false);
  return works.length > 1 || works.some((w) => w.unit !== "fixed");
};

// ─── Making and changing works ──────────────────────────────────────────────

/** The works of a new contract from what the app sent; an old app's lump sum becomes one fixed work */
export function worksForNewContract(contractType: string, body: { workItems?: unknown; totalAmount?: unknown }): { works: WorkItemData[]; legacy: boolean } {
  if (Array.isArray(body.workItems) && body.workItems.length > 0) return { works: buildWorkItems(body.workItems as WorkInput[]), legacy: false };
  const rupees = Number(body.totalAmount);
  if (!Number.isFinite(rupees) || rupees < 0) throw new ContractRateError("Valid total amount is required.");
  const paise = Math.round(rupees * 100);
  // A contract of 0 is allowed today (amount not known yet): it has no work until one is added
  return { works: paise > 0 ? [{ name: contractType, unit: "fixed", rate: 0, qty: 1, amount: paise }] : [], legacy: true };
}

export const rupeesOf = (paise: number): number => paise / 100;

/**
 * Adds works, or changes a rate, a planned quantity or a fixed amount. After the first bill a
 * change needs a reason (kept in `rateHistory`). A change never touches a bill already sent:
 * bills copy the rate. The quantity can't go below what bills already use.
 */
export async function changeWorkItems(input: {
  contractId: unknown;
  add?: WorkInput[];
  change?: Array<{ workItemId: unknown; rate?: unknown; qty?: unknown; amount?: unknown }>;
  drop?: unknown[];
  reason?: string;
  by?: unknown;
}): Promise<ContractDoc> {
  await connect();
  const contract = (await Contractor.findById(input.contractId).lean()) as unknown as ContractDoc | null;
  if (!contract) throw new MoneyError(404, "Contractor not found.");
  if (contract.status === "completed") throw new MoneyError(409, "This contract is completed.");
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  const works: WorkItemDoc[] = JSON.parse(JSON.stringify(contract.workItems ?? [])).map((w: WorkItemDoc) => ({ ...w, _id: oid(w._id) }));
  const billed = (w: WorkItemDoc) => (w.billedQty ?? 0) > 0;
  const anyBills = works.some(billed);
  const history = (w: WorkItemDoc, h: Partial<WorkItemDoc["rateHistory"][number]>) =>
    w.rateHistory.push({ ...h, reason, at: new Date(), ...(input.by ? { changedBy: oid(input.by) } : {}) } as never);
  for (const w of works) w.rateHistory = w.rateHistory ?? [];

  for (const c of input.change ?? []) {
    const w = works.find((x) => String(x._id) === String(c.workItemId));
    if (!w || w.isActive === false) throw new MoneyError(404, "This work is not in this contract.");
    if (billed(w) && !reason) throw new MoneyError(400, "A reason is needed to change a work that has bills, for example: Extra work, 2nd floor.");
    const next = buildWorkItem({
      name: w.name, unit: w.unit,
      rate: c.rate !== undefined ? c.rate : w.rate,
      qty: c.qty !== undefined ? c.qty : w.qty,
      amount: c.amount !== undefined ? c.amount : w.amount,
    });
    if (next.unit === "fixed" ? next.amount < w.billedQty : next.qty < w.billedQty) {
      throw new MoneyError(409, `"${w.name}" already has bills for ${w.billedQty}${w.unit === "fixed" ? " paise" : ` ${w.unit}`}. The plan can't be less than that.`);
    }
    if (next.rate !== w.rate || next.qty !== w.qty || next.amount !== w.amount) {
      history(w, { oldRate: w.rate, newRate: next.rate, oldQty: w.qty, newQty: next.qty });
    }
    w.rate = next.rate; w.qty = next.qty; w.amount = next.amount;
  }

  for (const id of input.drop ?? []) {
    const w = works.find((x) => String(x._id) === String(id));
    if (!w) throw new MoneyError(404, "This work is not in this contract.");
    if (billed(w)) throw new MoneyError(409, `"${w.name}" has bills, so it can't be removed.`);
    const withBill = await Bill.exists({ contractId: contract._id, "items.workItemId": w._id, status: { $ne: "void" } });
    if (withBill) throw new MoneyError(409, `"${w.name}" has bills, so it can't be removed.`);
    w.isActive = false;
  }

  if ((input.add ?? []).length > 0) {
    if (anyBills && !reason) throw new MoneyError(400, "A reason is needed to add a work after the first bill, for example: Extra work, 2nd floor.");
    const fresh = buildWorkItems(input.add!);
    const keys = new Set(works.filter((w) => w.isActive !== false).map((w) => w.name.toLowerCase()));
    for (const f of fresh) {
      if (keys.has(f.name.toLowerCase())) throw new MoneyError(409, `"${f.name}" is already in this contract. Change it instead.`);
      works.push({ ...f, _id: new Types.ObjectId(), billedQty: 0, isActive: true, rateHistory: reason ? [{ newRate: f.rate, newQty: f.qty, reason, at: new Date() }] : [] });
    }
  }

  const total = contractTotal(works);
  const alreadyPaid = Math.round((contract.totalPaid ?? 0) * 100);
  if (total < alreadyPaid) throw new MoneyError(400, `₹${(alreadyPaid / 100).toLocaleString("en-IN")} is already paid on this contract. The total can't be less than that.`);

  // Saved only if no payment and no bill changed the contract since it was read (compared in the update itself)
  const readBilled = (contract.workItems ?? []).map((w) => w.billedQty ?? 0);
  const saved = await Contractor.findOneAndUpdate(
    {
      _id: contract._id,
      status: { $ne: "completed" },
      $expr: {
        $and: [
          { $eq: [{ $map: { input: { $ifNull: ["$workItems", []] }, in: { $ifNull: ["$$this.billedQty", 0] } } }, readBilled] },
          { $gte: [total, { $round: [{ $multiply: [{ $sum: { $ifNull: ["$payments.amount", []] } }, 100] }, 0] }] },
        ],
      },
    },
    { $set: { workItems: works, totalAmount: total / 100 } },
    { new: true }
  );
  if (!saved) throw new MoneyError(409, "The contract changed or a payment or bill was saved at the same moment. Check it and try again.");
  return saved.toObject() as unknown as ContractDoc;
}

// ─── The quantity a work still has ──────────────────────────────────────────

/**
 * Adds `delta` (negative gives back) to what bills use of one work, in one conditional update:
 * it passes only while the total stays within the plan, so two bills sent together can't both
 * use the same sqft. With `overPlan` the plan is raised to fit (P7): the work's amount and the
 * contract total go up and the reason is kept in the work's history.
 * Returns false when the plan has not enough left.
 */
export async function reserveWork(
  contractId: unknown,
  workItemId: unknown,
  delta: number,
  overPlan?: { reason: string; by?: unknown }
): Promise<boolean> {
  const wid = oid(workItemId);
  const billedNew = { $round: [{ $add: ["$$w.billedQty", delta] }, 2] };
  const isFixed = { $eq: ["$$w.unit", "fixed"] };
  const limit = { $cond: [isFixed, "$$w.amount", "$$w.qty"] };
  const filter: Record<string, unknown> = { _id: oid(contractId), status: { $ne: "completed" }, workItems: { $elemMatch: { _id: wid, isActive: { $ne: false } } } };
  if (!overPlan && delta > 0) {
    filter.$expr = {
      $gt: [{ $size: { $filter: { input: "$workItems", as: "w", cond: { $and: [{ $eq: ["$$w._id", wid] }, { $lte: [billedNew, limit] }] } } } }, 0],
    };
  }
  const over = { $gt: [billedNew, limit] };
  const raised = {
    $mergeObjects: [
      "$$w",
      {
        billedQty: { $max: [0, billedNew] },
        qty: { $cond: [{ $and: [over, { $not: [isFixed] }] }, billedNew, "$$w.qty"] },
        amount: {
          $cond: [over, { $cond: [isFixed, billedNew, { $round: [{ $multiply: ["$$w.rate", billedNew] }, 0] }] }, "$$w.amount"],
        },
        rateHistory: {
          $cond: [
            over,
            {
              $concatArrays: [
                { $ifNull: ["$$w.rateHistory", []] },
                [{ oldQty: "$$w.qty", newQty: { $cond: [isFixed, "$$w.qty", billedNew] }, reason: overPlan?.reason ?? "", at: "$$NOW", ...(overPlan?.by ? { changedBy: oid(overPlan.by) } : {}) }],
              ],
            },
            { $ifNull: ["$$w.rateHistory", []] },
          ],
        },
      },
    ],
  };
  const result = await Contractor.collection.updateOne(filter, [
    { $set: { workItems: { $map: { input: "$workItems", as: "w", in: { $cond: [{ $eq: ["$$w._id", wid] }, raised, "$$w"] } } } } },
    {
      $set: {
        totalAmount: {
          $divide: [{ $sum: { $map: { input: { $filter: { input: "$workItems", cond: { $ne: ["$$this.isActive", false] } } }, in: "$$this.amount" } } }, 100],
        },
      },
    },
  ]);
  return result.modifiedCount === 1;
}

const unitWords = (w: { unit: string }) => (w.unit === "fixed" ? "" : ` ${w.unit}`);

/** "Slab: 3,500 sqft left in the plan" */
async function leftMessage(contractId: unknown, line: BillLine): Promise<string> {
  const c = (await Contractor.findById(contractId).select("workItems").lean()) as unknown as ContractDoc | null;
  const w = c?.workItems?.find((x) => String(x._id) === String(line.workItemId));
  if (!w) return `"${line.name}" is not in this contract.`;
  const left = w.unit === "fixed" ? w.amount - w.billedQty : round2(w.qty - w.billedQty);
  return w.unit === "fixed"
    ? `"${w.name}": only ₹${(Math.max(0, left) / 100).toLocaleString("en-IN")} is left in the plan.`
    : `"${w.name}": only ${Math.max(0, left).toLocaleString("en-IN")}${unitWords(w)} is left in the plan.`;
}

/** What a bill line uses of its work: the sqft, or for a fixed work the paise */
const useOf = (line: { unit?: string; qty?: number; amount: number }) => (line.unit === "fixed" ? line.amount : line.qty ?? 0);

type Reserved = { workItemId: unknown; amount: number };

async function reserveAll(contractId: unknown, lines: Array<{ workItemId: unknown; delta: number; name: string; unit: string }>, overPlan?: { reason: string; by?: unknown }) {
  const done: Reserved[] = [];
  for (const l of lines) {
    if (l.delta === 0) continue;
    const ok = await reserveWork(contractId, l.workItemId, l.delta, overPlan);
    if (!ok) {
      await giveBack(contractId, done);
      const message = l.delta > 0
        ? `${await leftMessage(contractId, { ...l, qty: l.delta, rate: 0, amount: 0 } as unknown as BillLine)} The owner can confirm more with a reason.`
        : "This work is not in the contract any more.";
      throw new MoneyError(409, message);
    }
    done.push({ workItemId: l.workItemId, amount: l.delta });
  }
  return done;
}

async function giveBack(contractId: unknown, done: Reserved[]) {
  for (const d of done) await reserveWork(contractId, d.workItemId, -d.amount);
}

// ─── Work bills ─────────────────────────────────────────────────────────────

const maySkipPlan = (actor: MoneyActor, contract?: Pick<ContractDoc, "staffId">) =>
  (actor.role === "owner" || actor.role === "admin" || actor.role === "partner") &&
  // nobody raises the plan of their own contract
  !(contract && actor.staffId && String(contract.staffId) === actor.staffId);

export interface SendBillInput {
  contract: ContractDoc;
  lines: Array<{ workItemId: unknown; qty?: unknown; amount?: unknown }>;
  billDate?: Date;
  note?: string;
  billNo?: string;
  photos?: string[];
  /** More than the plan has left: only the owner, an admin or a partner, with a reason (P7) */
  confirmOverPlan?: boolean;
  overPlanReason?: string;
  actor: MoneyActor;
}

/** Sends a work bill: the rate is copied from the contract; it is a due only once approved */
export async function sendWorkBill(input: SendBillInput): Promise<{ bill: IBill & { _id: Types.ObjectId } }> {
  await connect();
  const { contract, actor } = input;
  if (contract.status === "completed") throw new MoneyError(409, "This contract is completed.");
  const works = (contract.workItems ?? []).filter((w) => w.isActive !== false);
  if (works.length === 0) throw new MoneyError(409, "Add the works and rates to this contract first.");
  const lines = workBillLines(works, input.lines);
  const overPlan = input.confirmOverPlan
    ? (() => {
        if (!maySkipPlan(actor, contract)) throw new MoneyError(403, "Only the owner, an admin or a partner (not on their own contract) can allow more than the plan.");
        const reason = (input.overPlanReason ?? "").trim();
        if (!reason) throw new MoneyError(400, "Give a reason for going above the plan.");
        return { reason, by: actor.id };
      })()
    : undefined;

  const clientId = await contractClientId(contract.projectId);
  const payeeId = await contractPayee(contract, clientId);
  const done = await reserveAll(contract._id, lines.map((l) => ({ workItemId: l.workItemId, delta: useOf(l), name: l.name, unit: l.unit })), overPlan);
  try {
    const items: IBillItem[] = lines.map((l) => ({
      name: l.name, unit: l.unit, qty: l.qty, rate: l.rate, amount: l.amount,
      workItemId: oid(l.workItemId), sentQty: l.qty, sentAmount: l.amount,
    }));
    const { bill } = await createBill({
      clientId, projectId: contract.projectId, payeeId, kind: "work", items,
      total: items.reduce((sum, i) => sum + i.amount, 0),
      contractId: contract._id, billDate: input.billDate, note: input.note, billNo: input.billNo, photos: input.photos, actor,
    });
    if (actor.role === "contractor") {
      const staff = (await Staff.findById(contract.staffId).select("firstName lastName").lean()) as { firstName?: string; lastName?: string } | null;
      void notifyBillSent({ projectId: contract.projectId, contractorName: `${staff?.firstName ?? ""} ${staff?.lastName ?? ""}`.trim() || "A contractor", total: bill.total });
    }
    return { bill: bill as never };
  } catch (error) {
    await giveBack(contract._id, done);
    throw error;
  }
}

/** The lines the approver wants, matched to the bill's lines: `qty` (or `amount` for a fixed work) replaces the sent one */
export interface ApproveInput {
  contract: ContractDoc;
  billId: unknown;
  corrections?: Array<{ workItemId: unknown; qty?: unknown; amount?: unknown }>;
  confirmOverPlan?: boolean;
  overPlanReason?: string;
  actor: MoneyActor;
}

export async function approveBill(input: ApproveInput): Promise<{ bill: IBill & { _id: Types.ObjectId }; advanceUsed: number }> {
  await connect();
  const { contract, actor } = input;
  const clientId = await contractClientId(contract.projectId);
  const bill = (await Bill.findOne({ _id: oid(input.billId), clientId, contractId: contract._id, kind: "work" }).lean()) as unknown as (IBill & { _id: Types.ObjectId }) | null;
  if (!bill) throw new MoneyError(404, "Work bill not found.");
  if (bill.status !== "submitted") throw new MoneyError(409, "This bill was already answered.");

  // Final lines: the sent ones, with the approver's corrections; rate and unit always from the bill (copied at sending)
  const lines = bill.items.map((i) => {
    const fix = (input.corrections ?? []).find((c) => String(c.workItemId) === String(i.workItemId));
    const unit = i.unit as string;
    if (unit === "fixed") {
      const amount = fix?.amount === undefined ? i.amount : Number(fix.amount);
      if (!Number.isInteger(amount) || amount <= 0) throw new MoneyError(400, `The amount for "${i.name}" must be a whole number of paise, above 0.`);
      return { item: i, qty: 1, amount, unit, rate: 0 };
    }
    const rate = i.rate as number;
    // A corrected amount wins and gives the quantity; a corrected quantity gives the amount; no correction keeps what was sent
    if (fix?.amount !== undefined) {
      const amount = Number(fix.amount);
      if (!Number.isInteger(amount) || amount <= 0) throw new MoneyError(400, `The amount for "${i.name}" must be a whole number of paise, above 0.`);
      return { item: i, qty: qtyForAmount({ name: i.name, rate }, amount), amount, unit, rate };
    }
    if (fix?.qty === undefined) return { item: i, qty: i.qty as number, amount: i.amount, unit, rate };
    const qty = qtyOf(fix.qty, `The quantity of "${i.name}"`);
    return { item: i, qty, amount: amountOf(unit, rate, qty), unit, rate };
  });
  for (const c of input.corrections ?? []) {
    if (!bill.items.some((i) => String(i.workItemId) === String(c.workItemId))) throw new MoneyError(400, "A correction is for a work that is not in this bill.");
  }

  const overPlan = input.confirmOverPlan
    ? (() => {
        const reason = (input.overPlanReason ?? "").trim();
        if (!reason) throw new MoneyError(400, "Give a reason for going above the plan.");
        return { reason, by: actor.id };
      })()
    : undefined;
  if (overPlan && !maySkipPlan(actor, contract)) throw new MoneyError(403, "Only the owner, an admin or a partner can allow more than the plan.");

  // Only the difference from what the bill already holds is asked of the plan
  const deltas = lines.map((l) => ({
    workItemId: l.item.workItemId, name: l.item.name, unit: l.unit,
    delta: l.unit === "fixed" ? l.amount - (l.item.amount as number) : round2(l.qty - (l.item.qty as number)),
  }));
  const done = await reserveAll(contract._id, deltas, overPlan);
  try {
    const items: IBillItem[] = lines.map((l) => ({
      name: l.item.name, unit: l.unit, qty: l.qty, rate: l.rate, amount: l.amount,
      workItemId: l.item.workItemId, sentQty: l.item.sentQty ?? (l.item.qty as number), sentAmount: l.item.sentAmount ?? l.item.amount,
    }));
    const total = items.reduce((sum, i) => sum + i.amount, 0);
    const held = retentionOf(total, contract.retentionPercent);
    const { bill: approved } = await approveWorkBill({ clientId, billId: bill._id, items, held, actor });
    // Money paid ahead for the work goes against the new due. An advance does not: it is on top of the
    // bills until the end of the contract (settleAdvance)
    let advanceUsed = 0;
    try {
      const advances = await advanceIds({ staffId: contract.staffId, projectId: contract.projectId });
      advanceUsed = (await applyAdvances({ clientId, billId: bill._id, skip: advances, actor })).used;
      advanceUsed += await settleAdvance({ contractId: contract._id, by: actor.id });
    } catch (error) {
      console.error("Applying the advance to an approved work bill failed (the bill stays approved):", error);
    }
    const fresh = (await Bill.findById(bill._id).lean()) as unknown as IBill & { _id: Types.ObjectId };
    void approved;
    void notifyContractor({
      projectId: contract.projectId, staffId: contract.staffId, title: "Work bill approved",
      body: approvedMessage(fresh.total, fresh.total !== (fresh.sentTotal ?? fresh.total)),
    });
    return { bill: fresh, advanceUsed };
  } catch (error) {
    await giveBack(contract._id, done);
    throw error;
  }
}

export async function rejectBill(input: { contract: ContractDoc; billId: unknown; reason: string; actor: MoneyActor }): Promise<{ bill: IBill & { _id: Types.ObjectId } }> {
  await connect();
  const clientId = await contractClientId(input.contract.projectId);
  const found = (await Bill.findOne({ _id: oid(input.billId), clientId, contractId: input.contract._id, kind: "work" }).lean()) as unknown as (IBill & { _id: Types.ObjectId }) | null;
  if (!found) throw new MoneyError(404, "Work bill not found.");
  const { bill } = await rejectWorkBill({ clientId, billId: found._id, reason: input.reason, actor: input.actor });
  // The bill is rejected first (only one answer wins); then what it held goes back to the plan
  for (const i of found.items) await reserveWork(input.contract._id, i.workItemId, -(i.unit === "fixed" ? (i.amount as number) : (i.qty as number)));
  void notifyContractor({ projectId: input.contract.projectId, staffId: input.contract.staffId, title: "Work bill rejected", body: `Your work bill was rejected: ${input.reason.trim()}` });
  return { bill: bill as never };
}

// ─── The advance ────────────────────────────────────────────────────────────
// An advance is given on top of the bills: ₹50,000 advance and a ₹40,000 bill make ₹90,000 given, and
// the bill is paid in full. It is part of the contract amount, so it is used at the end: once the bills
// due are more than what is left to give on the contract, the advance covers the difference.

type PaidContract = { _id: unknown; payments?: Array<{ _id?: unknown; amount?: number; paymentType?: string }> };
const paidPaise = (c: PaidContract): number => Math.round((c.payments ?? []).reduce((sum, p) => sum + (Number(p.amount) || 0), 0) * 100);
const isAdvance = (p: { paymentType?: string }) => p.paymentType === "advance";

/** The request ids (mirror.ts) of the payments marked as an advance on these contracts */
async function advanceIds(contracts: Record<string, unknown>): Promise<string[]> {
  const rows = (await Contractor.find(contracts).select("payments").lean()) as unknown as PaidContract[];
  return rows.flatMap((c) => (c.payments ?? []).filter(isAdvance).map((p) => `contractor:${String(c._id)}:${String(p._id)}`));
}

/** What approved bills took off this contract as a discount, in paise */
async function contractDiscount(contractId: unknown): Promise<number> {
  const bills = (await Bill.find({ contractId: oid(contractId), kind: "work", status: { $in: ["open", "paid"] } }).select("discount").lean()) as unknown as IBill[];
  return bills.reduce((sum, b) => sum + (b.discount ?? 0), 0);
}

/**
 * Uses the advance on the bills due, only for the part the contract has no money left for, so the total
 * given never passes the contract. `all` (final settlement) uses it for everything due.
 * Call it after anything that raises what is due or lowers what is left. Returns the paise used.
 */
export async function settleAdvance(input: { contractId: unknown; by?: unknown; all?: boolean }): Promise<number> {
  await connect();
  const c = (await Contractor.findById(input.contractId).select("projectId totalAmount payments").lean()) as unknown as (PaidContract & ContractDoc) | null;
  const only = c ? await advanceIds({ _id: c._id }) : [];
  if (!c || only.length === 0) return 0;
  const due = await contractDue(c._id);
  const left = Math.max(0, Math.round((Number(c.totalAmount) || 0) * 100) - (await contractDiscount(c._id)) - paidPaise(c));
  let need = input.all ? due : due - left;
  if (need <= 0) return 0;

  const clientId = await contractClientId(c.projectId);
  // The route has checked the caller; no new money moves here
  const actor = systemActor(input.by, clientId);
  const open = (await Bill.find({ contractId: oid(c._id), kind: "work", status: "open" }).sort({ billDate: 1, _id: 1 }).select("_id").lean()) as unknown as Array<{ _id: Types.ObjectId }>;
  let used = 0;
  for (const bill of open) {
    if (need <= 0) break;
    const part = (await applyAdvances({ clientId, billId: bill._id, only, max: need, actor })).used;
    need -= part;
    used += part;
  }
  return used;
}

// ─── Final settlement ───────────────────────────────────────────────────────

/** Open work bills of the contract: what is still due, in paise */
export async function contractDue(contractId: unknown): Promise<number> {
  const bills = (await Bill.find({ contractId: oid(contractId), kind: "work", status: "open" }).lean()) as unknown as IBill[];
  return bills.reduce((sum, b) => sum + (b.total - b.discount - b.held - b.paid), 0);
}

/** Step 1 of settling: gives back the security money and uses the advance. The balance is then paid in the usual way. */
export async function releaseSecurity(input: { contract: ContractDoc; actor: MoneyActor }): Promise<{ released: number; advanceUsed: number; due: number }> {
  await connect();
  const clientId = await contractClientId(input.contract.projectId);
  const { released } = await releaseHeld({ clientId, contractId: input.contract._id, actor: input.actor });
  const advanceUsed = await settleAdvance({ contractId: input.contract._id, by: input.actor.id, all: true });
  return { released, advanceUsed, due: await contractDue(input.contract._id) };
}

/**
 * Step 2: closes the contract. Nothing may wait for approval, no security money may be held, and
 * nothing may be due, unless the owner closes the rest with a reason (a discount on each bill).
 * Quantity that was never billed is closed: it is not owed.
 */
export async function completeContract(input: { contract: ContractDoc; closeReason?: string; actor: MoneyActor }): Promise<{ contract: ContractDoc; writtenOff: number; closedWorks: number }> {
  await connect();
  const { contract, actor } = input;
  if (contract.status === "completed") throw new MoneyError(409, "This contract is already completed.");
  const clientId = await contractClientId(contract.projectId);
  const waiting = await Bill.countDocuments({ contractId: contract._id, kind: "work", status: "submitted" });
  if (waiting > 0) throw new MoneyError(409, `${waiting} work bill${waiting === 1 ? " is" : "s are"} waiting for approval. Approve or reject ${waiting === 1 ? "it" : "them"} first.`);
  const held = (await Bill.find({ contractId: contract._id, kind: "work", status: { $in: ["open", "paid"] }, held: { $gt: 0 } }).lean()).length;
  if (held > 0) throw new MoneyError(409, "Give back the security money first.");

  const reason = (input.closeReason ?? "").trim();
  // Unbilled quantity is closed: the plan becomes what was billed
  const works = ((await Contractor.findById(contract._id).select("workItems").lean()) as unknown as ContractDoc).workItems ?? [];
  let closedWorks = 0;
  const closed = works.map((w) => {
    if (w.isActive === false) return w;
    const left = w.unit === "fixed" ? w.amount - w.billedQty : round2(w.qty - w.billedQty);
    if (left <= 0) return w;
    closedWorks += 1;
    return w.unit === "fixed"
      ? { ...w, amount: w.billedQty, closedQty: left }
      : { ...w, qty: w.billedQty, amount: amountOf(w.unit, w.rate, w.billedQty || 0), closedQty: left };
  });
  const newTotal = contractTotal(closed);
  // Checked before anything is written: more paid than the work approved can't be closed
  const paidNow = paidPaise((await Contractor.findById(contract._id).select("payments").lean()) as unknown as PaidContract);
  if (newTotal < paidNow) throw new MoneyError(409, "More is paid than the work approved. Reverse the extra payment, then close the contract.");

  // The rest of the advance pays the last bills
  await settleAdvance({ contractId: contract._id, by: actor.id, all: true });
  const due = await contractDue(contract._id);

  let writtenOff = 0;
  if (due > 0) {
    if (!reason) throw new MoneyError(409, `₹${(due / 100).toLocaleString("en-IN")} is still due. Pay it, or close it with a reason.`);
    if (actor.role !== "owner" && actor.role !== "admin") throw new MoneyError(403, "Only the owner or an admin can close a balance with a reason.");
    const open = (await Bill.find({ contractId: contract._id, kind: "work", status: "open" }).lean()) as unknown as Array<IBill & { _id: Types.ObjectId }>;
    for (const b of open) {
      const left = b.total - b.discount - b.held - b.paid;
      if (left > 0) {
        await addDiscount({ clientId, billId: b._id, amount: left, reason: `Contract closed: ${reason}`, actor });
        writtenOff += left;
      }
    }
  }

  const saved = await Contractor.findOneAndUpdate(
    {
      _id: contract._id, status: { $ne: "completed" },
      $expr: { $gte: [newTotal, { $round: [{ $multiply: [{ $sum: { $ifNull: ["$payments.amount", []] } }, 100] }, 0] }] },
    },
    {
      $set: {
        workItems: closed, totalAmount: newTotal / 100, status: "completed",
        settlement: { at: new Date(), by: Types.ObjectId.isValid(actor.id) ? oid(actor.id) : undefined, reason: reason || undefined, writtenOff, closedWorks },
      },
    },
    { new: true }
  );
  if (!saved) {
    throw new MoneyError(409, "More is paid than the work approved. Reverse the extra payment, then close the contract.");
  }
  return { contract: saved.toObject() as unknown as ContractDoc, writtenOff, closedWorks };
}

// ─── What the contractor screens show ───────────────────────────────────────

export interface ContractSummary {
  /** paise: the contract (sum of the works) */
  contract: number;
  /** work approved: open and paid work bills */
  approved: number;
  discount: number;
  held: number;
  /** all payments on the contract, advance included */
  paid: number;
  /** open bills' due: one number that explains "why is this due" */
  dueNow: number;
  /** money given that no bill has used yet: the advance, and money paid ahead of approved work */
  advance: number;
  /** all payments marked as an advance */
  advanceGiven: number;
  /** what is left to give on the contract: contract, less discounts, less everything given */
  balance: number;
  /** contract − what bills (waiting or approved) already use */
  toBeBilled: number;
  waitingApproval: number;
  works: Array<{ id: string; name: string; unit: string; rate: number; qty: number; amount: number; billedQty: number; billedAmount: number; percent: number; isActive: boolean; closedQty: number; materialCost: number }>;
  /** paise: material used in this contract's sections with no work chosen, so a low material cost isn't trusted by mistake (Step 19) */
  materialNoWork: number;
  /** paise: material recorded for this contract's work type as a whole, so it is in no single work's material */
  materialContract: number;
}

/** The contractor himself doesn't see what the owner spends on material for his work (Step 19) */
export const withoutMaterial = (s: ContractSummary): ContractSummary => ({
  ...s, materialNoWork: 0, materialContract: 0, works: s.works.map((w) => ({ ...w, materialCost: 0 })),
});

export async function contractSummary(contractId: unknown): Promise<ContractSummary> {
  await connect();
  const c = (await Contractor.findById(contractId).lean()) as unknown as (ContractDoc & PaidContract) | null;
  if (!c) throw new MoneyError(404, "Contractor not found.");
  const bills = (await Bill.find({ contractId: oid(contractId), kind: "work" }).lean()) as unknown as IBill[];
  const counted = bills.filter((b) => b.status === "open" || b.status === "paid");
  const sum = (list: IBill[], f: (b: IBill) => number) => list.reduce((s, b) => s + f(b), 0);
  const approved = sum(counted, (b) => b.total);
  const held = sum(counted, (b) => b.held);
  const discount = sum(counted, (b) => b.discount);
  const paid = paidPaise(c);
  const dueNow = sum(bills.filter((b) => b.status === "open"), (b) => b.total - b.discount - b.held - b.paid);
  // Material used for each work (a label chosen on the usage form), in paise. Usage costs are rupees.
  const usedRows = ((await Projects.findById(c.projectId).select("MaterialUsed").lean()) as unknown as { MaterialUsed?: Array<{ totalCost?: number; sectionId?: string; work?: { workItemId?: string; contractId?: string } }> } | null)?.MaterialUsed ?? [];
  const sections = [...((c as unknown as { sectionIds?: string[] }).sectionIds ?? []), ...((c as unknown as { sectionId?: string }).sectionId ? [(c as unknown as { sectionId: string }).sectionId] : [])].map(String);
  const paise = (rows: typeof usedRows) => Math.round(rows.reduce((t, r) => t + (Number(r.totalCost) || 0), 0) * 100);
  const materialNoWork = paise(usedRows.filter((r) => !r.work && (sections.length === 0 || sections.includes(String(r.sectionId)))));
  const materialContract = paise(usedRows.filter((r) => String(r.work?.contractId) === String(contractId) && !r.work?.workItemId));
  const works = (c.workItems ?? []).map((w) => {
    const materialCost = paise(usedRows.filter((r) => r.work?.workItemId && String(r.work.workItemId) === String(w._id)));
    // What the bills really say (waiting or approved), not quantity × today's rate
    const billedAmount = sum(bills.filter((b) => b.status !== "rejected" && b.status !== "void"), (b) =>
      (b.items ?? []).filter((i) => String(i.workItemId) === String(w._id)).reduce((t, i) => t + i.amount, 0));
    const base = w.unit === "fixed" ? w.amount : w.qty;
    return {
      id: String(w._id), name: w.name, unit: w.unit, rate: w.rate, qty: w.qty, amount: w.amount, billedQty: w.billedQty ?? 0, billedAmount,
      percent: base > 0 ? Math.min(100, Math.round(((w.billedQty ?? 0) / base) * 100)) : 0,
      isActive: w.isActive !== false, closedQty: w.closedQty ?? 0, materialCost,
    };
  });
  const active = works.filter((w) => w.isActive);
  const contract = contractTotal(active);
  return {
    contract, approved, discount, held, paid, dueNow,
    advance: Math.max(0, paid - (approved - held - discount - dueNow)),
    advanceGiven: paidPaise({ _id: c._id, payments: (c.payments ?? []).filter(isAdvance) }),
    balance: Math.max(0, contract - discount - paid),
    toBeBilled: active.reduce((s, w) => s + Math.max(0, w.amount - w.billedAmount), 0),
    waitingApproval: sum(bills.filter((b) => b.status === "submitted"), (b) => b.total),
    works, materialNoWork, materialContract,
  };
}
