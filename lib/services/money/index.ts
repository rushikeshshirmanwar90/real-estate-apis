// The one money service (plan step 9). It is the only code that writes bills and
// payments. Every write that touches more than one record runs in one
// transaction (requireTransaction): all saved, or none. A bill is never paid
// above its due: that is checked inside the database update itself, so two
// payments at the same moment can't both pass.
//
// Money is whole paise. Totals are worked out only by `balances`.
// Who may do what is checked here as well as in the routes (plan, "Who can do
// what"); a route still checks that a partner or contractor belongs to the site
// or contract and passes the site ids in `actor`.
import { ClientSession, Types } from "mongoose";
import connect from "@/lib/db";
import { Bill, BILL_KINDS, type BillKind, type IBill, type IBillItem } from "@/lib/models/Xsite/Bill";
import { Contractor } from "@/lib/models/Xsite/Contractor";
import { Payee } from "@/lib/models/Xsite/Payee";
import { Projects } from "@/lib/models/Project";
import {
  PAYMENT_METHODS,
  PayeePayment,
  type IAllocation,
  type IPayeePayment,
  type PaymentMethod,
} from "@/lib/models/Xsite/PayeePayment";
import { PartnershipTransaction } from "@/lib/models/Xsite/PartnershipTransaction";
import { Partnership } from "@/lib/models/Xsite/Partnership";
import { PaymentCommitment } from "@/lib/models/Xsite/PaymentCommitment";
import { resolvePaymentAttribution } from "@/lib/services/partnershipService";
import { requireTransaction } from "@/lib/utils/transaction-helper";

// ─── Errors and who is acting ───────────────────────────────────────────────

export class MoneyError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message);
    this.name = "MoneyError";
  }
}

export interface MoneyActor {
  /** LoginUser or account id: saved as `recordedBy` */
  id: string;
  role: "owner" | "admin" | "partner" | "contractor" | "staff";
  /** A partner: the sites he is an active partner on (the route fills this in) */
  siteIds?: string[];
  /** The actor's own staff id: nobody pays their own contract */
  staffId?: string;
  /** Staff with `manageContractors` (D4): may pay contractors, never vendors */
  manageContractors?: boolean;
}

const isAdmin = (actor: MoneyActor) => actor.role === "owner" || actor.role === "admin";

/** Owner or admin; a partner only for sites he is a partner on */
function requireCanPay(actor: MoneyActor, projectIds: Array<string | Types.ObjectId> = []) {
  if (isAdmin(actor)) return;
  if (actor.role === "partner") {
    const allowed = new Set(actor.siteIds ?? []);
    if (projectIds.length > 0 && projectIds.every((p) => allowed.has(String(p)))) return;
  }
  throw new MoneyError(403, "You are not allowed to record payments here.");
}

function requireAdmin(actor: MoneyActor, what: string) {
  if (!isAdmin(actor)) throw new MoneyError(403, `Only the owner or an admin can ${what}.`);
}

// ─── Small helpers ──────────────────────────────────────────────────────────

const toId = (value: unknown, what: string): Types.ObjectId => {
  if (!Types.ObjectId.isValid(String(value ?? ""))) throw new MoneyError(400, `${what} is not valid.`);
  return new Types.ObjectId(String(value));
};

const wholePaise = (value: unknown, what: string, { min = 1 }: { min?: number } = {}): number => {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
    throw new MoneyError(400, `${what} must be a whole number of paise${min > 0 ? ", above 0" : ""}.`);
  }
  return value;
};

const reasonOf = (value: unknown): string => {
  const reason = typeof value === "string" ? value.trim() : "";
  if (!reason) throw new MoneyError(400, "A reason is required.");
  return reason;
};

const isDuplicateKey = (error: unknown) => (error as { code?: number } | null)?.code === 11000;

const dueOf = (b: Pick<IBill, "total" | "discount" | "held" | "paid">) => b.total - b.discount - b.held - b.paid;

/** The due, as a database expression (use it in $expr and in update pipelines) */
const DUE = { $subtract: [{ $subtract: ["$total", "$discount"] }, { $add: ["$held", "$paid"] }] };

type Doc<T> = T & { _id: Types.ObjectId };

/** findOneAndUpdate on the raw collection, so an update pipeline reaches the database as written */
async function updateOneBill(
  filter: Record<string, unknown>,
  update: Record<string, unknown>[],
  session?: ClientSession
): Promise<Doc<IBill> | null> {
  const result = (await Bill.collection.findOneAndUpdate(filter, update, {
    returnDocument: "after",
    session,
  })) as unknown as Doc<IBill> | { value: Doc<IBill> | null } | null;
  if (result && "value" in (result as object) && !("clientId" in (result as object))) return (result as { value: Doc<IBill> | null }).value;
  return result as Doc<IBill> | null;
}

/** Changes the project's Spent (rupees) by `paise`, for work bills counted in it */
const addToSpent = (projectId: Types.ObjectId, paise: number, session: ClientSession) =>
  Projects.updateOne({ _id: projectId }, { $inc: { spent: paise / 100 } }, { session });

/** Adds `amount` to a bill's paid, only while that stays within the due */
const payBillUpdate = (amount: number) => [
  { $set: { paid: { $add: ["$paid", amount] }, updatedAt: new Date() } },
  { $set: { status: { $cond: [{ $eq: [DUE, 0] }, "paid", "$status"] } } },
];

const STATUS_WORDS: Record<string, string> = {
  submitted: "waiting for approval",
  rejected: "rejected",
  paid: "already paid",
  void: "cancelled",
};

function billNotPayable(bill: Doc<IBill>): MoneyError {
  return new MoneyError(409, `This bill is ${STATUS_WORDS[bill.status] ?? bill.status}, so it can't be paid.`);
}

const plain = <T>(doc: unknown): T => {
  const d = doc as { toObject?: () => T };
  return (d && typeof d.toObject === "function" ? d.toObject() : d) as T;
};

/** Closes the promises of a paid bill, or refreshes the amounts of an open one (rupees, as promises always are) */
async function syncPromises(billId: Types.ObjectId, session: ClientSession) {
  const bill = (await Bill.findById(billId).session(session).lean()) as Doc<IBill> | null;
  if (!bill) return;
  if (bill.status === "paid" || dueOf(bill) <= 0) {
    await PaymentCommitment.updateMany(
      { billId, status: { $ne: "resolved" } },
      { $set: { status: "resolved", resolvedAt: new Date(), resolvedReason: "paid_full" } },
      { session }
    );
  } else if (bill.status === "open") {
    await PaymentCommitment.updateMany(
      { billId, status: { $ne: "resolved" } },
      { $set: { amountDue: dueOf(bill) / 100, totalCost: (bill.total - bill.discount) / 100 } },
      { session }
    );
  }
}

async function findPayee(clientId: Types.ObjectId, payeeId: Types.ObjectId, session?: ClientSession) {
  const payee = await Payee.findOne({ _id: payeeId, clientId, mergedInto: null }).session(session ?? null).lean();
  if (!payee) throw new MoneyError(404, "Payee not found.");
  return payee;
}

// ─── Bills ──────────────────────────────────────────────────────────────────

export interface CreateBillInput {
  clientId: string | Types.ObjectId;
  projectId: string | Types.ObjectId;
  payeeId: string | Types.ObjectId;
  kind: BillKind;
  /** paise */
  total: number;
  /** paise held back (security money, P4) */
  held?: number;
  items?: IBillItem[];
  contractId?: string | Types.ObjectId;
  orderId?: string | Types.ObjectId;
  billNo?: string;
  billDate?: Date;
  photos?: string[];
  /** A work bill: the sender's note and place */
  note?: string;
  /** The same purchase never creates two bills: a repeat returns the first */
  sourceKey?: string;
  /** Only an owner or admin may choose "open" for a work bill; otherwise work bills start "submitted" */
  status?: "submitted" | "open";
  actor: MoneyActor;
}

export async function createBill(input: CreateBillInput): Promise<{ bill: Doc<IBill>; created: boolean }> {
  const { actor } = input;
  const clientId = toId(input.clientId, "Company");
  const projectId = toId(input.projectId, "Site");
  const payeeId = toId(input.payeeId, "Payee");
  if (!BILL_KINDS.includes(input.kind)) throw new MoneyError(400, "Unknown bill kind.");
  if (input.kind === "work" && actor.role === "contractor") {
    // a contractor sends a work bill for his own contract; the route checks the contract
  } else {
    requireCanPay(actor, [projectId]);
  }
  const total = wholePaise(input.total, "The bill total");
  const held = wholePaise(input.held ?? 0, "The held amount", { min: 0 });
  const items = input.items ?? [];
  if (items.length > 0 && items.reduce((sum, i) => sum + (Number(i.amount) || 0), 0) !== total) {
    throw new MoneyError(400, "The items don't add up to the bill total.");
  }
  await connect();
  await findPayee(clientId, payeeId);

  const status = input.kind === "work" ? (isAdmin(actor) && input.status === "open" ? "open" : "submitted") : "open";
  try {
    const bill = await Bill.create({
      clientId,
      projectId,
      payeeId,
      kind: input.kind,
      items,
      contractId: input.contractId ? toId(input.contractId, "Contract") : undefined,
      orderId: input.orderId ? toId(input.orderId, "Order") : undefined,
      billNo: input.billNo,
      billDate: input.billDate ?? new Date(),
      photos: input.photos ?? [],
      note: input.note,
      sentTotal: input.kind === "work" ? total : undefined,
      total,
      held,
      status,
      sourceKey: input.sourceKey,
      createdBy: Types.ObjectId.isValid(actor.id) ? new Types.ObjectId(actor.id) : undefined,
    });
    return { bill: plain<Doc<IBill>>(bill), created: true };
  } catch (error) {
    if (isDuplicateKey(error) && input.sourceKey) {
      const existing = await Bill.findOne({ clientId, sourceKey: input.sourceKey }).lean();
      if (existing) return { bill: existing as unknown as Doc<IBill>, created: false };
    }
    if ((error as { name?: string }).name === "ValidationError") throw new MoneyError(400, (error as Error).message);
    throw error;
  }
}

/** Owner or admin: lowers what is due. Never above the due. */
export async function addDiscount(input: {
  clientId: string | Types.ObjectId;
  billId: string | Types.ObjectId;
  amount: number;
  reason: string;
  actor: MoneyActor;
}): Promise<{ bill: Doc<IBill> }> {
  requireAdmin(input.actor, "give a discount");
  const clientId = toId(input.clientId, "Company");
  const billId = toId(input.billId, "Bill");
  const amount = wholePaise(input.amount, "The discount");
  const reason = reasonOf(input.reason);
  await connect();

  const updated = await requireTransaction(async (session) => {
    const changed = await updateOneBill(
      { _id: billId, clientId, status: "open", $expr: { $gte: [DUE, amount] } },
      [
        { $set: { discount: { $add: ["$discount", amount] }, discountReason: reason, updatedAt: new Date() } },
        { $set: { status: { $cond: [{ $eq: [DUE, 0] }, "paid", "$status"] } } },
      ],
      session
    );
    if (changed?.inSpent) await addToSpent(changed.projectId, -amount, session);
    return changed;
  });
  if (!updated) {
    const bill = (await Bill.findOne({ _id: billId, clientId }).lean()) as Doc<IBill> | null;
    if (!bill) throw new MoneyError(404, "Bill not found.");
    if (bill.status !== "open") throw billNotPayable(bill);
    throw new MoneyError(409, "A discount can't be more than what is due.");
  }
  if (updated.status === "paid") {
    await requireTransaction(async (session) => syncPromises(billId, session));
  }
  return { bill: updated };
}

/** Owner or admin: cancels a bill that has no money paid on it. */
export async function voidBill(input: {
  clientId: string | Types.ObjectId;
  billId: string | Types.ObjectId;
  reason: string;
  actor: MoneyActor;
}): Promise<{ bill: Doc<IBill> }> {
  requireAdmin(input.actor, "cancel a bill");
  const clientId = toId(input.clientId, "Company");
  const billId = toId(input.billId, "Bill");
  const reason = reasonOf(input.reason);
  await connect();

  const bill = await requireTransaction(async (session) => {
    const updated = await updateOneBill(
      { _id: billId, clientId, status: { $in: ["open", "submitted", "rejected"] }, paid: 0 },
      [{ $set: { status: "void", voidReason: reason, updatedAt: new Date() } }],
      session
    );
    if (updated?.inSpent) await addToSpent(updated.projectId, -(updated.total - updated.discount), session);
    if (updated) {
      await PaymentCommitment.updateMany(
        { billId, status: { $ne: "resolved" } },
        { $set: { status: "resolved", resolvedAt: new Date(), resolvedReason: "manually_cleared" } },
        { session }
      );
    }
    return updated;
  });
  if (!bill) {
    const existing = (await Bill.findOne({ _id: billId, clientId }).lean()) as Doc<IBill> | null;
    if (!existing) throw new MoneyError(404, "Bill not found.");
    if (existing.paid > 0) throw new MoneyError(409, "This bill has payments. Reverse them first.");
    throw new MoneyError(409, `This bill is ${STATUS_WORDS[existing.status] ?? existing.status}.`);
  }
  return { bill };
}

// ─── Work bills: approve, reject, release security money (Step 16) ─────────

/** Owner, admin, or a partner on the site: never on their own contract */
async function requireCanApprove(actor: MoneyActor, bill: Doc<IBill>) {
  if (!isAdmin(actor)) {
    if (actor.role !== "partner" || !(actor.siteIds ?? []).includes(String(bill.projectId))) {
      throw new MoneyError(403, "Only the owner, an admin or a partner on this site can approve work bills.");
    }
  }
  const payee = await Payee.findById(bill.payeeId).lean();
  if (payee?.staffId && actor.staffId && String(payee.staffId) === actor.staffId) {
    throw new MoneyError(403, "Nobody can approve their own work bill.");
  }
}

async function findWorkBill(clientId: Types.ObjectId, billId: Types.ObjectId): Promise<Doc<IBill>> {
  const bill = (await Bill.findOne({ _id: billId, clientId }).lean()) as Doc<IBill> | null;
  if (!bill || bill.kind !== "work") throw new MoneyError(404, "Work bill not found.");
  return bill;
}

/**
 * Approves a work bill: the approver's quantities and amounts become the bill, the sender's
 * stay beside them (`sentQty`, `sentAmount`, `sentTotal`), and the bill becomes a due.
 * `items` are the final lines (the route works the amounts out from the contract rates);
 * `held` is the security money kept back from this bill.
 */
export async function approveWorkBill(input: {
  clientId: string | Types.ObjectId;
  billId: string | Types.ObjectId;
  items: IBillItem[];
  held: number;
  actor: MoneyActor;
}): Promise<{ bill: Doc<IBill> }> {
  const clientId = toId(input.clientId, "Company");
  const billId = toId(input.billId, "Bill");
  await connect();
  const bill = await findWorkBill(clientId, billId);
  await requireCanApprove(input.actor, bill);
  if (bill.status !== "submitted") throw new MoneyError(409, `This bill is ${STATUS_WORDS[bill.status] ?? bill.status}, so it can't be approved.`);
  if (input.items.length === 0) throw new MoneyError(400, "A bill needs at least one line.");
  const total = input.items.reduce((sum, i) => sum + wholePaise(i.amount, "A line amount", { min: 0 }), 0);
  if (total <= 0) throw new MoneyError(400, "The approved total must be above 0. Reject the bill instead.");
  const held = wholePaise(input.held, "The held amount", { min: 0 });
  if (held > total) throw new MoneyError(400, "The held amount can't be more than the bill.");
  const sentTotal = bill.sentTotal ?? bill.total;

  // An older contract's opening bill is for work already logged as labor, which Spent has counted
  const inSpent = !bill.sourceKey?.startsWith("migrate:");

  const updated = await requireTransaction(async (session) => {
    const changed = await updateOneBill(
      { _id: billId, clientId, kind: "work", status: "submitted" },
      [
        {
          $set: {
            items: input.items, total, held, sentTotal, status: "open", inSpent,
            approvedBy: Types.ObjectId.isValid(input.actor.id) ? new Types.ObjectId(input.actor.id) : null,
            approvedAt: new Date(), updatedAt: new Date(),
          },
        },
      ],
      session
    );
    if (changed && inSpent) await addToSpent(changed.projectId, total, session);
    return changed;
  });
  if (!updated) throw new MoneyError(409, "The bill was approved or changed at the same moment. Check it and try again.");
  return { bill: updated };
}

/** Rejects a work bill with a reason; the quantities it held go back to the contract (the route does that) */
export async function rejectWorkBill(input: {
  clientId: string | Types.ObjectId;
  billId: string | Types.ObjectId;
  reason: string;
  actor: MoneyActor;
}): Promise<{ bill: Doc<IBill> }> {
  const clientId = toId(input.clientId, "Company");
  const billId = toId(input.billId, "Bill");
  const reason = reasonOf(input.reason);
  await connect();
  const bill = await findWorkBill(clientId, billId);
  await requireCanApprove(input.actor, bill);
  const updated = await updateOneBill(
    { _id: billId, clientId, kind: "work", status: "submitted" },
    [{ $set: { status: "rejected", rejectReason: reason, updatedAt: new Date() } }]
  );
  if (!updated) throw new MoneyError(409, `This bill is ${STATUS_WORDS[bill.status] ?? bill.status}, so it can't be rejected.`);
  return { bill: updated };
}

/**
 * Puts money a payee already holds on this site against a bill, oldest first. `only` and `skip`
 * pick the payments by their request id; `max` is the most to use (paise).
 */
export async function applyAdvances(input: {
  clientId: string | Types.ObjectId;
  billId: string | Types.ObjectId;
  only?: string[];
  skip?: string[];
  max?: number;
  actor: MoneyActor;
}): Promise<{ used: number }> {
  const clientId = toId(input.clientId, "Company");
  const billId = toId(input.billId, "Bill");
  await connect();
  const bill = (await Bill.findOne({ _id: billId, clientId }).lean()) as Doc<IBill> | null;
  if (!bill || bill.status !== "open") return { used: 0 };
  const advances = (await PayeePayment.find({
    clientId, payeeId: bill.payeeId, advanceProjectId: bill.projectId, reversesId: null, reversedBy: null,
    ...(input.only ? { requestId: { $in: input.only } } : input.skip?.length ? { requestId: { $nin: input.skip } } : {}),
  }).sort({ date: 1, _id: 1 }).lean()) as unknown as Array<Doc<IPayeePayment>>;
  let used = 0;
  for (const p of advances) {
    const fresh = (await Bill.findById(billId).lean()) as Doc<IBill> | null;
    const due = fresh ? dueOf(fresh) : 0;
    if (!fresh || fresh.status !== "open" || due <= 0) break;
    const take = Math.min(due, advanceOf(p), (input.max ?? Infinity) - used);
    if (take <= 0) continue;
    await useAdvance({ clientId, paymentId: p._id, billId, amount: take, actor: input.actor });
    used += take;
  }
  return { used };
}

/** Final settlement: gives back the security money held on a contract's bills. Returns the paise released. */
export async function releaseHeld(input: {
  clientId: string | Types.ObjectId;
  contractId: string | Types.ObjectId;
  actor: MoneyActor;
}): Promise<{ released: number }> {
  const clientId = toId(input.clientId, "Company");
  const contractId = toId(input.contractId, "Contract");
  const { actor } = input;
  if (!isAdmin(actor) && actor.role !== "partner" && !actor.manageContractors) {
    throw new MoneyError(403, "You are not allowed to settle contracts.");
  }
  await connect();
  const filter = { clientId, contractId, kind: "work", status: { $in: ["open", "paid"] }, held: { $gt: 0 } };
  return requireTransaction(async (session) => {
    const bills = (await Bill.find(filter).session(session).lean()) as unknown as Array<Doc<IBill>>;
    const released = bills.reduce((sum, b) => sum + b.held, 0);
    if (released > 0) {
      await Bill.collection.updateMany(
        filter,
        [{ $set: { held: 0, updatedAt: new Date() } }, { $set: { status: { $cond: [{ $eq: [DUE, 0] }, "paid", "open"] } } }],
        { session }
      );
    }
    return { released };
  });
}

// ─── Payments ───────────────────────────────────────────────────────────────

export interface RecordPaymentInput {
  clientId: string | Types.ObjectId;
  payeeId: string | Types.ObjectId;
  /** paise */
  amount: number;
  method: PaymentMethod;
  date?: Date;
  reference?: string;
  note?: string;
  proof?: string;
  /** The bills picked, each with the part to pay (whole due if left out). Without it: oldest first */
  allocations?: Array<{ billId: string | Types.ObjectId; amount?: number }>;
  /** Oldest first only over these sites */
  projectIds?: Array<string | Types.ObjectId>;
  /** Money above what is due is kept as an advance, only when this is true (P6) */
  asAdvance?: boolean;
  advanceProjectId?: string | Types.ObjectId;
  /** Partner or pool: needed when the site has a partnership */
  paidBy?: unknown;
  requestId?: string;
  /**
   * Set only by the mirror (mirror.ts), which copies a payment the old routes have
   * already saved, checked and written to the partner account. A mirrored payment
   * writes no partner account line and has no partnership rule: doing it again
   * would count the money twice.
   */
  mirror?: boolean;
  /** Mirror only: settle no bill (money paid ahead of any bill, such as a contract payment) */
  skipBills?: boolean;
  actor: MoneyActor;
}

export interface RecordPaymentResult {
  payment: Doc<IPayeePayment>;
  /** paise kept as an advance by this payment */
  advance: number;
  /** True when this requestId was saved before: the first answer is returned and nothing is written */
  replayed: boolean;
}

const advanceOf = (p: Pick<IPayeePayment, "amount" | "allocations">) =>
  p.amount - p.allocations.reduce((sum, a) => sum + a.amount, 0);

const replayOf = (payment: Doc<IPayeePayment>): RecordPaymentResult => ({ payment, advance: advanceOf(payment), replayed: true });

async function findByRequestId(clientId: Types.ObjectId, requestId: string | undefined, session?: ClientSession) {
  if (!requestId) return null;
  return (await PayeePayment.findOne({ clientId, requestId })
    .session(session ?? null)
    .lean()) as Doc<IPayeePayment> | null;
}

/**
 * Saves a payment, settles the bills and writes the promise and the partner
 * account, in one transaction. The same requestId twice is saved once.
 */
export async function recordPayment(input: RecordPaymentInput): Promise<RecordPaymentResult> {
  const { actor } = input;
  if (!isAdmin(actor) && actor.role !== "partner" && !actor.manageContractors) {
    throw new MoneyError(403, "You are not allowed to record payments here.");
  }
  const clientId = toId(input.clientId, "Company");
  const payeeId = toId(input.payeeId, "Payee");
  const amount = wholePaise(input.amount, "The payment amount");
  if (!PAYMENT_METHODS.includes(input.method)) throw new MoneyError(400, "Unknown payment method.");
  const requestId = typeof input.requestId === "string" && input.requestId.trim() ? input.requestId.trim() : undefined;
  await connect();

  try {
    return await requireTransaction((session) => writePayment({ ...input, clientId, payeeId, amount, requestId }, session));
  } catch (error) {
    if (isDuplicateKey(error) && requestId) {
      const first = await findByRequestId(clientId, requestId);
      if (first) return replayOf(first);
    }
    if ((error as { name?: string }).name === "ValidationError") throw new MoneyError(400, (error as Error).message);
    throw error;
  }
}

type PaymentPlan = { bill: Doc<IBill>; amount: number };

async function planAllocations(
  input: RecordPaymentInput & { clientId: Types.ObjectId; payeeId: Types.ObjectId; amount: number },
  session: ClientSession
): Promise<PaymentPlan[]> {
  const { clientId, payeeId } = input;
  if (input.skipBills) return [];
  if (input.allocations && input.allocations.length > 0) {
    const ids = input.allocations.map((a) => toId(a.billId, "Bill"));
    if (new Set(ids.map(String)).size !== ids.length) throw new MoneyError(400, "A bill is picked twice.");
    const bills = (await Bill.find({ _id: { $in: ids }, clientId, payeeId }).session(session).lean()) as unknown as Array<Doc<IBill>>;
    const byId = new Map(bills.map((b) => [String(b._id), b]));
    // A bill picked with a part gets exactly that part. Bills picked without one
    // share the rest of the payment in the order picked, each up to its due.
    const picked = input.allocations.map((a, i) => {
      const bill = byId.get(String(ids[i]));
      if (!bill) throw new MoneyError(404, "Bill not found for this payee.");
      if (bill.status !== "open") throw billNotPayable(bill);
      const due = dueOf(bill);
      const part = a.amount === undefined ? undefined : wholePaise(a.amount, "A bill's part");
      if (part !== undefined && part > due) throw new MoneyError(400, "A part is above what is due on that bill.");
      return { bill, due, part };
    });
    let left = input.amount - picked.reduce((sum, p) => sum + (p.part ?? 0), 0);
    if (left < 0) throw new MoneyError(400, "The bills picked add up to more than the payment.");
    const plan: PaymentPlan[] = [];
    for (const p of picked) {
      const part = p.part ?? Math.min(left, p.due);
      if (p.part === undefined) left -= part;
      if (part > 0) plan.push({ bill: p.bill, amount: part });
    }
    return plan;
  }
  const filter: Record<string, unknown> = { clientId, payeeId, status: "open" };
  if (input.projectIds?.length) filter.projectId = { $in: input.projectIds.map((p) => toId(p, "Site")) };
  const open = (await Bill.find(filter).sort({ billDate: 1, _id: 1 }).session(session).lean()) as unknown as Array<Doc<IBill>>;
  const plan: PaymentPlan[] = [];
  let left = input.amount;
  for (const bill of open) {
    if (left <= 0) break;
    const part = Math.min(left, dueOf(bill));
    if (part <= 0) continue;
    plan.push({ bill, amount: part });
    left -= part;
  }
  return plan;
}

async function writePayment(
  input: RecordPaymentInput & { clientId: Types.ObjectId; payeeId: Types.ObjectId; amount: number; requestId?: string },
  session: ClientSession
): Promise<RecordPaymentResult> {
  const { clientId, payeeId, amount, requestId, actor } = input;

  const first = await findByRequestId(clientId, requestId, session);
  if (first) return replayOf(first);

  const payee = await findPayee(clientId, payeeId, session);
  if (payee.staffId && actor.staffId && String(payee.staffId) === actor.staffId) {
    throw new MoneyError(403, "Nobody can pay their own contract.");
  }

  const plan = await planAllocations(input, session);
  const allocated = plan.reduce((sum, p) => sum + p.amount, 0);
  if (allocated > amount) throw new MoneyError(400, "The bills picked add up to more than the payment.");
  const extra = amount - allocated;
  let advanceProjectId: Types.ObjectId | undefined;
  if (extra > 0) {
    if (!input.asAdvance) {
      throw new MoneyError(400, "The payment is above what is due. Paying more is only allowed as an Advance.");
    }
    if (!input.advanceProjectId) throw new MoneyError(400, "An advance needs the site it is for.");
    advanceProjectId = toId(input.advanceProjectId, "Advance site");
  }

  const projectIds = [...new Set([...plan.map((p) => String(p.bill.projectId)), ...(advanceProjectId ? [String(advanceProjectId)] : [])])];
  if (projectIds.length === 0) throw new MoneyError(400, "There is no bill to pay and no advance asked for.");
  // Staff with manageContractors pay contractors on any site, nobody else's payees (D4)
  if (!(actor.manageContractors && payee.type === "contractor")) requireCanPay(actor, projectIds);

  // A partnership site: one site only, and who paid must be clear
  const partnerships = input.mirror
    ? []
    : await Partnership.find({
        projectId: { $in: projectIds.map((p) => new Types.ObjectId(p)) },
        status: "active",
      })
        .session(session)
        .lean();
  let attribution: Awaited<ReturnType<typeof resolvePaymentAttribution>> | null = null;
  if (partnerships.length > 0) {
    if (projectIds.length > 1) {
      throw new MoneyError(400, "A site with a partnership must be paid on its own. One payment can cover only one site.");
    }
    if (!input.paidBy) throw new MoneyError(400, "Say who paid: a partner or the pool.");
    attribution = await resolvePaymentAttribution(projectIds[0], input.paidBy);
    if (!attribution.ok) throw new MoneyError(400, attribution.error);
    if (!attribution.value) throw new MoneyError(400, "Say who paid: a partner or the pool.");
  }

  const allocations: IAllocation[] = plan.map((p) => ({
    billId: p.bill._id,
    projectId: p.bill.projectId,
    amount: p.amount,
    at: new Date(),
  }));
  const [created] = await PayeePayment.create(
    [
      {
        clientId,
        payeeId,
        amount,
        date: input.date ?? new Date(),
        method: input.method,
        reference: input.reference,
        note: input.note,
        proof: input.proof,
        allocations,
        advanceProjectId,
        paidBy: attribution?.ok ? attribution.value?.paidBy : undefined,
        recordedBy: toId(actor.id, "User"),
        requestId,
      },
    ],
    { session }
  );

  for (const p of plan) {
    const updated = await updateOneBill(
      { _id: p.bill._id, clientId, status: "open", $expr: { $gte: [DUE, p.amount] } },
      payBillUpdate(p.amount),
      session
    );
    if (!updated) throw new MoneyError(409, "A bill was paid or changed at the same moment. Check it and try again.");
    await syncPromises(p.bill._id, session);
  }

  if (attribution?.ok && attribution.value) {
    const { partnership, paidBy, partner } = attribution.value;
    const category = payee.type === "contractor" ? "contractor" : "material";
    await PartnershipTransaction.insertMany(
      [
        {
          partnershipId: partnership._id,
          clientId: partnership.clientId,
          projectId: partnership.projectId,
          kind: "payment",
          category,
          amount: amount / 100,
          paidFrom: paidBy.type,
          partnerId: partner?.partnerId,
          partnerName: partner?.name,
          source: { entity: category, ids: [String(created._id), ...plan.map((p) => String(p.bill._id))], label: payee.name },
          description: payee.name,
          date: input.date ?? new Date(),
          recordedBy: { userId: actor.id, userType: actor.role },
        },
      ],
      { session }
    );
  }

  const payment = plain<Doc<IPayeePayment>>(created);
  return { payment, advance: extra, replayed: false };
}

/** Puts an advance the payee already holds against a new bill. The payment's amount never changes. */
export async function useAdvance(input: {
  clientId: string | Types.ObjectId;
  paymentId: string | Types.ObjectId;
  billId: string | Types.ObjectId;
  amount: number;
  actor: MoneyActor;
}): Promise<{ payment: Doc<IPayeePayment>; bill: Doc<IBill> }> {
  const { actor } = input;
  if (!isAdmin(actor) && actor.role !== "partner") throw new MoneyError(403, "You are not allowed to record payments here.");
  const clientId = toId(input.clientId, "Company");
  const paymentId = toId(input.paymentId, "Payment");
  const billId = toId(input.billId, "Bill");
  const amount = wholePaise(input.amount, "The amount");
  await connect();

  return requireTransaction(async (session) => {
    const payment = (await PayeePayment.findOne({ _id: paymentId, clientId }).session(session).lean()) as Doc<IPayeePayment> | null;
    if (!payment) throw new MoneyError(404, "Payment not found.");
    if (payment.reversesId) throw new MoneyError(400, "A reversal has no advance.");
    if (payment.reversedBy) throw new MoneyError(409, "This payment was reversed.");
    if (!payment.advanceProjectId) throw new MoneyError(400, "This payment has no advance.");
    const bill = (await Bill.findOne({ _id: billId, clientId, payeeId: payment.payeeId }).session(session).lean()) as Doc<IBill> | null;
    if (!bill) throw new MoneyError(404, "Bill not found for this payee.");
    if (bill.status !== "open") throw billNotPayable(bill);
    if (String(bill.projectId) !== String(payment.advanceProjectId)) {
      throw new MoneyError(400, "This advance is for another site.");
    }
    requireCanPay(actor, [bill.projectId]);
    const payee = await findPayee(clientId, payment.payeeId, session);
    if (payee.staffId && actor.staffId && String(payee.staffId) === actor.staffId) {
      throw new MoneyError(403, "Nobody can pay their own contract.");
    }
    if (amount > advanceOf(payment)) throw new MoneyError(409, "There is not that much advance left.");

    const moved = await PayeePayment.collection.updateOne(
      {
        _id: paymentId,
        reversedBy: null,
        $expr: { $gte: [{ $subtract: ["$amount", { $sum: "$allocations.amount" }] }, amount] },
      },
      { $push: { allocations: { billId, projectId: bill.projectId, amount, at: new Date() } } as never },
      { session }
    );
    if (moved.modifiedCount !== 1) throw new MoneyError(409, "There is not that much advance left.");

    const updated = await updateOneBill(
      { _id: billId, clientId, status: "open", $expr: { $gte: [DUE, amount] } },
      payBillUpdate(amount),
      session
    );
    if (!updated) throw new MoneyError(409, "The bill was paid or changed at the same moment. Check it and try again.");
    await syncPromises(billId, session);
    const after = (await PayeePayment.findById(paymentId).session(session).lean()) as Doc<IPayeePayment>;
    return { payment: after, bill: updated };
  });
}

/** The contract and its own payment entry a mirrored contractor payment was copied from (mirror.ts) */
const contractPaymentOf = (requestId: string | undefined) => {
  const m = /^contractor:([0-9a-f]{24}):([0-9a-f]{24})$/i.exec(requestId ?? "");
  return m ? { contractId: new Types.ObjectId(m[1]), paymentId: new Types.ObjectId(m[2]) } : null;
};

/**
 * Owner or admin: undoes a payment with a reversal entry. Both stay visible.
 * The bills it paid are due again; its partner account line is voided. A contractor's
 * payment is taken off his contract too, so the contract shows what was really given.
 */
export async function reversePayment(input: {
  clientId: string | Types.ObjectId;
  paymentId: string | Types.ObjectId;
  reason: string;
  requestId?: string;
  actor: MoneyActor;
}): Promise<{ reversal: Doc<IPayeePayment>; replayed: boolean }> {
  requireAdmin(input.actor, "reverse a payment");
  const clientId = toId(input.clientId, "Company");
  const paymentId = toId(input.paymentId, "Payment");
  const reason = reasonOf(input.reason);
  const requestId = typeof input.requestId === "string" && input.requestId.trim() ? input.requestId.trim() : undefined;
  await connect();

  try {
    return await requireTransaction(async (session) => {
      const earlier = await findByRequestId(clientId, requestId, session);
      if (earlier) return { reversal: earlier, replayed: true };

      const original = (await PayeePayment.findOne({ _id: paymentId, clientId }).session(session).lean()) as Doc<IPayeePayment> | null;
      if (!original) throw new MoneyError(404, "Payment not found.");
      if (original.reversesId) throw new MoneyError(409, "A reversal can't be reversed.");
      if (original.reversedBy) throw new MoneyError(409, "This payment was already reversed.");

      const [created] = await PayeePayment.create(
        [
          {
            clientId,
            payeeId: original.payeeId,
            amount: original.amount,
            date: new Date(),
            method: original.method,
            allocations: original.allocations,
            recordedBy: toId(input.actor.id, "User"),
            requestId,
            reversesId: original._id,
            reason,
          },
        ],
        { session }
      );

      const marked = await PayeePayment.collection.updateOne(
        { _id: original._id, reversedBy: null },
        { $set: { reversedBy: created._id } },
        { session }
      );
      if (marked.modifiedCount !== 1) throw new MoneyError(409, "This payment was already reversed.");

      const perBill = new Map<string, number>();
      for (const a of original.allocations) perBill.set(String(a.billId), (perBill.get(String(a.billId)) ?? 0) + a.amount);
      for (const [billId, part] of perBill) {
        const updated = await updateOneBill(
          { _id: new Types.ObjectId(billId), clientId, paid: { $gte: part } },
          [
            { $set: { paid: { $subtract: ["$paid", part] }, updatedAt: new Date() } },
            { $set: { status: { $cond: [{ $eq: ["$status", "void"] }, "void", { $cond: [{ $eq: [DUE, 0] }, "paid", "open"] }] } } },
          ],
          session
        );
        if (!updated) throw new MoneyError(409, "A bill's paid amount is less than this payment. Run the money check.");
      }

      const onContract = contractPaymentOf(original.requestId);
      if (onContract) {
        await Contractor.collection.updateOne(
          { _id: onContract.contractId },
          [
            { $set: { payments: { $filter: { input: { $ifNull: ["$payments", []] }, cond: { $ne: ["$$this._id", onContract.paymentId] } } } } },
            { $set: { totalPaid: { $sum: "$payments.amount" }, updatedAt: "$$NOW" } },
          ],
          { session }
        );
      }

      await PartnershipTransaction.updateMany(
        { status: "active", "source.ids": { $in: [String(original._id), ...(onContract ? [String(onContract.paymentId)] : [])] } },
        { $set: { status: "void", voidedAt: new Date(), voidReason: `Payment reversed: ${reason}` } },
        { session }
      );
      return { reversal: plain<Doc<IPayeePayment>>(created), replayed: false };
    });
  } catch (error) {
    if (isDuplicateKey(error)) {
      const again = (await findByRequestId(clientId, requestId)) ?? (await PayeePayment.findOne({ clientId, reversesId: paymentId }).lean());
      if (again) {
        if (requestId && (again as Doc<IPayeePayment>).requestId === requestId) return { reversal: again as Doc<IPayeePayment>, replayed: true };
        throw new MoneyError(409, "This payment was already reversed.");
      }
    }
    throw error;
  }
}

// ─── Totals: the only place they are worked out ─────────────────────────────

export interface MoneyTotals {
  /** paise: bills that are open or paid */
  billed: number;
  discount: number;
  held: number;
  paid: number;
  /** billed - discount - held - paid, open bills only */
  due: number;
  /** Money paid ahead and not yet put against a bill */
  advance: number;
  /** Work bills waiting for approval: never counted as due */
  awaitingApproval: number;
}

const emptyTotals = (): MoneyTotals => ({ billed: 0, discount: 0, held: 0, paid: 0, due: 0, advance: 0, awaitingApproval: 0 });

export async function balances(input: {
  clientId: string | Types.ObjectId;
  projectId?: string | Types.ObjectId;
  payeeId?: string | Types.ObjectId;
  /** Only these sites (a partner's) */
  projectIds?: Array<string | Types.ObjectId>;
  /** Only these payees (one type, or a contractor's own) */
  payeeIds?: Array<string | Types.ObjectId>;
}): Promise<{ total: MoneyTotals; byPayee: Array<MoneyTotals & { payeeId: string }> }> {
  const clientId = toId(input.clientId, "Company");
  await connect();
  const billMatch: Record<string, unknown> = { clientId };
  const payMatch: Record<string, unknown> = { clientId, reversesId: null, reversedBy: null };
  if (input.projectId) {
    billMatch.projectId = toId(input.projectId, "Site");
    payMatch.advanceProjectId = billMatch.projectId;
  }
  if (input.projectIds) {
    const sites = input.projectIds.map((p) => toId(p, "Site"));
    const one = billMatch.projectId as Types.ObjectId | undefined;
    const list = one ? sites.filter((x) => x.equals(one)) : sites;
    billMatch.projectId = { $in: list };
    payMatch.advanceProjectId = { $in: list };
  }
  if (input.payeeId) {
    billMatch.payeeId = toId(input.payeeId, "Payee");
    payMatch.payeeId = billMatch.payeeId;
  }
  if (input.payeeIds) {
    const ids = input.payeeIds.map((p) => toId(p, "Payee"));
    const one = billMatch.payeeId as Types.ObjectId | undefined;
    const list = one ? ids.filter((x) => x.equals(one)) : ids;
    billMatch.payeeId = { $in: list };
    payMatch.payeeId = { $in: list };
  }
  const counted = { $in: ["$status", ["open", "paid"]] };
  const sumIf = (cond: unknown, value: unknown) => ({ $sum: { $cond: [cond, value, 0] } });

  const [billRows, advanceRows] = await Promise.all([
    Bill.aggregate([
      { $match: billMatch },
      {
        $group: {
          _id: "$payeeId",
          billed: sumIf(counted, "$total"),
          discount: sumIf(counted, "$discount"),
          held: sumIf(counted, "$held"),
          paid: sumIf(counted, "$paid"),
          due: sumIf({ $eq: ["$status", "open"] }, DUE),
          awaitingApproval: sumIf({ $eq: ["$status", "submitted"] }, "$total"),
        },
      },
    ]),
    PayeePayment.aggregate([
      { $match: payMatch },
      { $group: { _id: "$payeeId", advance: { $sum: { $subtract: ["$amount", { $sum: "$allocations.amount" }] } } } },
    ]),
  ]);

  const rows = new Map<string, MoneyTotals & { payeeId: string }>();
  const row = (payeeId: unknown) => {
    const key = String(payeeId);
    if (!rows.has(key)) rows.set(key, { payeeId: key, ...emptyTotals() });
    return rows.get(key)!;
  };
  for (const r of billRows) Object.assign(row(r._id), { billed: r.billed, discount: r.discount, held: r.held, paid: r.paid, due: r.due, awaitingApproval: r.awaitingApproval });
  for (const r of advanceRows) row(r._id).advance = r.advance;

  const total = emptyTotals();
  for (const r of rows.values()) {
    (Object.keys(total) as Array<keyof MoneyTotals>).forEach((k) => (total[k] += r[k]));
  }
  return { total, byPayee: [...rows.values()] };
}

