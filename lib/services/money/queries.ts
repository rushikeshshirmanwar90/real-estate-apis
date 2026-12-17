// What the payments screens read (plan Step 12): totals, the payment list, vendor and contractor
// accounts, merging vendors, and equipment and other costs. Everything is whole paise and filtered
// by `access` first, so a list can never hold more than the caller may see.
import mongoose, { Types } from "mongoose";
import { Projects } from "@/lib/models/Project";
import * as staffModels from "@/lib/models/users/Staff";
import { Bill, type IBill } from "@/lib/models/Xsite/Bill";
import { PartnershipTransaction } from "@/lib/models/Xsite/PartnershipTransaction";
import { PaymentCommitment } from "@/lib/models/Xsite/PaymentCommitment";
import { Payee, nameKeyOf, type IPayee } from "@/lib/models/Xsite/Payee";
import { PayeePayment, PAYMENT_METHODS, type IPayeePayment, type PaymentMethod } from "@/lib/models/Xsite/PayeePayment";
import { requireTransaction } from "@/lib/utils/transaction-helper";
import connect from "@/lib/db";
import {
  billScope, partFor, partIds, paymentScope, payeeFilterOf, visibleAmount,
  type AccessPart, type MoneyAccess,
} from "./access";
import { balances, MoneyError, type MoneyTotals } from "./index";
import type { Model } from "mongoose";

const { Staff } = staffModels as unknown as { Staff: Model<{ firstName?: string; lastName?: string }> };

type Doc<T> = T & { _id: Types.ObjectId };
const oid = (v: unknown) => new Types.ObjectId(String(v));
const DAY = 24 * 60 * 60 * 1000;
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ─── Pages ──────────────────────────────────────────────────────────────────

export interface PageInput {
  page?: unknown;
  limit?: unknown;
}
export interface Page<T> {
  items: T[];
  page: number;
  limit: number;
  total: number;
  hasMore: boolean;
}
export const pageOf = (input: PageInput, max = 100, fallback = 20) => {
  const page = Math.max(1, Math.floor(Number(input.page) || 1));
  const limit = Math.min(max, Math.max(1, Math.floor(Number(input.limit) || fallback)));
  return { page, limit, skip: (page - 1) * limit };
};
const asPage = <T>(items: T[], total: number, p: { page: number; limit: number }): Page<T> => ({
  items, page: p.page, limit: p.limit, total, hasMore: p.page * p.limit < total,
});

// ─── Balances the caller may see ────────────────────────────────────────────

const emptyTotals = (): MoneyTotals => ({ billed: 0, discount: 0, held: 0, paid: 0, due: 0, advance: 0, awaitingApproval: 0 });
const add = (a: MoneyTotals, b: MoneyTotals): MoneyTotals => {
  const out = { ...a };
  (Object.keys(out) as Array<keyof MoneyTotals>).forEach((k) => (out[k] += b[k]));
  return out;
};

/** The one place a screen's totals come from: `balances`, once for each slice the caller may see */
export async function visibleBalances(
  access: MoneyAccess,
  clientId: unknown,
  opts: { projectId?: string; payeeIds?: Types.ObjectId[] } = {}
): Promise<{ total: MoneyTotals; byType: Record<"vendor" | "contractor", MoneyTotals>; byPayee: Map<string, MoneyTotals> }> {
  const slices = await partIds(access, clientId);
  const byType = { vendor: emptyTotals(), contractor: emptyTotals() };
  const byPayee = new Map<string, MoneyTotals>();
  for (const { part, ids } of slices) {
    const wanted = opts.payeeIds ? ids.filter((i) => opts.payeeIds!.some((w) => w.equals(i))) : ids;
    if (wanted.length === 0) continue;
    if (opts.projectId && part.sites !== "all" && !part.sites.includes(opts.projectId)) continue;
    const result = await balances({
      clientId: oid(clientId),
      payeeIds: wanted,
      ...(opts.projectId ? { projectId: opts.projectId } : {}),
      ...(part.sites === "all" ? {} : { projectIds: part.sites }),
    });
    byType[part.type] = add(byType[part.type], result.total);
    for (const row of result.byPayee) {
      const { payeeId, ...totals } = row;
      byPayee.set(payeeId, totals);
    }
  }
  return { total: add(byType.vendor, byType.contractor), byType, byPayee };
}

// ─── Overview ───────────────────────────────────────────────────────────────

export interface Overview {
  /** paise: what is due on open bills */
  owe: number;
  overdue: number;
  next7Days: number;
  /** Due later than 7 days */
  later: number;
  /** Open bills with no pay-by date */
  noDate: number;
  awaitingApproval: number;
  advance: number;
  paidThisMonth: number;
  vendors: { due: number };
  contractors: { due: number };
}

/** The earliest open pay-by date of each bill: promises linked to the bill, or to its stock or contract */
async function dueDates(bills: Array<Doc<IBill>>): Promise<Map<string, Date>> {
  const batchOf = new Map<string, string[]>();
  const byContract = new Map<string, string[]>();
  for (const b of bills) {
    batchOf.set(String(b._id), (b.items ?? []).map((i) => i.batchId).filter(Boolean).map(String));
    if (b.contractId) byContract.set(String(b.contractId), [...(byContract.get(String(b.contractId)) ?? []), String(b._id)]);
  }
  const batchToBills = new Map<string, string[]>();
  for (const [billId, batches] of batchOf) for (const x of batches) batchToBills.set(x, [...(batchToBills.get(x) ?? []), billId]);
  const promises = (await PaymentCommitment.find({
    status: { $ne: "resolved" },
    $or: [
      { billId: { $in: bills.map((b) => b._id) } },
      { entityType: "material", entityId: { $in: [...batchToBills.keys()].map(oid) } },
      { entityType: "contractor", entityId: { $in: [...byContract.keys()].map(oid) } },
    ],
  })
    .select("billId entityType entityId commitmentDate")
    .lean()) as unknown as Array<{ billId?: Types.ObjectId; entityType: string; entityId?: Types.ObjectId; commitmentDate?: Date }>;
  const dates = new Map<string, Date>();
  const put = (billId: string, date?: Date) => {
    if (!date) return;
    const old = dates.get(billId);
    if (!old || date < old) dates.set(billId, date);
  };
  for (const p of promises) {
    if (p.billId) put(String(p.billId), p.commitmentDate);
    else if (p.entityType === "material") (batchToBills.get(String(p.entityId)) ?? []).forEach((b) => put(b, p.commitmentDate));
    else if (p.entityType === "contractor") (byContract.get(String(p.entityId)) ?? []).forEach((b) => put(b, p.commitmentDate));
  }
  return dates;
}

export async function overview(access: MoneyAccess, clientId: unknown, projectId?: string, now = new Date()): Promise<Overview> {
  await connect();
  const { total, byType } = await visibleBalances(access, clientId, { projectId });
  const slices = await partIds(access, clientId);
  const bills = (await Bill.find({
    clientId: oid(clientId), status: "open", ...(projectId ? { projectId: oid(projectId) } : {}), ...billScope(slices),
  }).lean()) as unknown as Array<Doc<IBill>>;
  const dates = await dueDates(bills);

  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const out: Overview = {
    owe: total.due, overdue: 0, next7Days: 0, later: 0, noDate: 0,
    awaitingApproval: total.awaitingApproval, advance: total.advance, paidThisMonth: 0,
    vendors: { due: byType.vendor.due }, contractors: { due: byType.contractor.due },
  };
  for (const b of bills) {
    const due = b.total - b.discount - b.held - b.paid;
    const date = dates.get(String(b._id));
    if (!date) out.noDate += due;
    else if (+date < today) out.overdue += due;
    else if (+date < today + 8 * DAY) out.next7Days += due;
    else out.later += due;
  }

  // Paid this month: payments dated this month that were not reversed, what the caller may see
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const payees = (await Payee.find({ clientId: oid(clientId) }).select("type staffId").lean()) as unknown as Array<Doc<IPayee>>;
  const typeOf = new Map(payees.map((p) => [String(p._id), p]));
  const paid = (await PayeePayment.find({
    clientId: oid(clientId), reversesId: null, reversedBy: null, date: { $gte: monthStart },
    ...paymentScope(slices),
    ...(projectId ? { $and: [{ $or: [{ "allocations.projectId": oid(projectId) }, { advanceProjectId: oid(projectId) }] }] } : {}),
  }).lean()) as unknown as Array<Doc<IPayeePayment>>;
  for (const p of paid) {
    const payee = typeOf.get(String(p.payeeId));
    const part = payee && partFor(access, payee);
    const onlyThis: AccessPart | undefined = part && projectId ? { ...part, sites: part.sites === "all" ? [projectId] : part.sites.filter((s) => s === projectId) } : part;
    out.paidThisMonth += visibleAmount(onlyThis, p);
  }
  return out;
}

// ─── Payments list ──────────────────────────────────────────────────────────

export interface PaymentFilters extends PageInput {
  projectId?: string;
  payeeId?: string;
  from?: Date;
  to?: Date;
  method?: PaymentMethod;
}

export interface PaymentView {
  id: string;
  payee: { id: string; name: string; type: string };
  /** paise; for a partner only the part on their sites */
  amount: number;
  /** True when the caller sees only a part of this payment */
  partial: boolean;
  date: Date;
  method: PaymentMethod;
  reference?: string;
  note?: string;
  proof?: string;
  recordedBy: { id: string; name?: string };
  paidBy?: unknown;
  /** "Pool" or the partner's name, on a partnership site */
  paidByName?: string;
  allocations: Array<{ billId: string; projectId: string; amount: number; billNo?: string; kind?: string; billDate?: Date }>;
  /** paise kept ahead for the next bill */
  advance: number;
  advanceProjectId?: string;
  reversed: boolean;
  reversedBy?: string;
  isReversal: boolean;
  reversesId?: string;
  reason?: string;
}

async function namesOf(ids: Array<Types.ObjectId | string>): Promise<Map<string, string>> {
  const unique = [...new Set(ids.map(String))].filter((i) => Types.ObjectId.isValid(i)).map(oid);
  const staff = (await Staff.find({ _id: { $in: unique } }).select("firstName lastName").lean()) as unknown as Array<{ _id: Types.ObjectId; firstName?: string; lastName?: string }>;
  const names = new Map(staff.map((s) => [String(s._id), `${s.firstName ?? ""} ${s.lastName ?? ""}`.trim()]));
  const rest = unique.filter((i) => !names.has(String(i)));
  if (rest.length) {
    const found = (await mongoose.connection.collection("admins").find({ _id: { $in: rest } }).project({ firstName: 1, lastName: 1 }).toArray()) as Array<{ _id: Types.ObjectId; firstName?: string; lastName?: string }>;
    found.forEach((a) => names.set(String(a._id), `${a.firstName ?? ""} ${a.lastName ?? ""}`.trim()));
  }
  return names;
}

async function viewPayments(access: MoneyAccess, rows: Array<Doc<IPayeePayment>>): Promise<PaymentView[]> {
  const payees = (await Payee.find({ _id: { $in: rows.map((r) => r.payeeId) } }).select("name type staffId").lean()) as unknown as Array<Doc<IPayee>>;
  const payeeById = new Map(payees.map((p) => [String(p._id), p]));
  const billIds = rows.flatMap((r) => r.allocations.map((a) => a.billId));
  const bills = (await Bill.find({ _id: { $in: billIds } }).select("billNo kind billDate").lean()) as unknown as Array<Doc<IBill>>;
  const billById = new Map(bills.map((b) => [String(b._id), b]));
  const names = await namesOf(rows.map((r) => r.recordedBy));
  const lines = (await PartnershipTransaction.find({ status: "active", "source.ids": { $in: rows.map((r) => String(r._id)) } })
    .select("paidFrom partnerName source.ids")
    .lean()) as unknown as Array<{ paidFrom?: string; partnerName?: string; source: { ids: string[] } }>;
  const paidByName = new Map<string, string>();
  for (const l of lines) for (const i of l.source.ids) paidByName.set(i, l.paidFrom === "pool" ? "Pool" : l.partnerName ?? "Partner");
  return rows.map((r) => {
    const payee = payeeById.get(String(r.payeeId));
    const part = payee && partFor(access, payee);
    const mine = part && part.sites !== "all" ? new Set(part.sites) : null;
    const allocations = r.allocations
      .filter((a) => !mine || mine.has(String(a.projectId)))
      .map((a) => {
        const b = billById.get(String(a.billId));
        return { billId: String(a.billId), projectId: String(a.projectId), amount: a.amount, billNo: b?.billNo, kind: b?.kind, billDate: b?.billDate };
      });
    const amount = visibleAmount(part, r);
    const allocated = r.allocations.reduce((s, a) => s + a.amount, 0);
    const advanceVisible = !mine || (r.advanceProjectId && mine.has(String(r.advanceProjectId)));
    return {
      id: String(r._id),
      payee: { id: String(r.payeeId), name: payee?.name ?? "", type: payee?.type ?? "vendor" },
      amount,
      partial: amount !== r.amount,
      date: r.date,
      method: r.method,
      reference: r.reference,
      note: r.note,
      proof: r.proof,
      recordedBy: { id: String(r.recordedBy), name: names.get(String(r.recordedBy)) },
      paidBy: r.paidBy,
      paidByName: paidByName.get(String(r._id)),
      allocations,
      advance: advanceVisible ? r.amount - allocated : 0,
      advanceProjectId: r.advanceProjectId ? String(r.advanceProjectId) : undefined,
      reversed: Boolean(r.reversedBy),
      reversedBy: r.reversedBy ? String(r.reversedBy) : undefined,
      isReversal: Boolean(r.reversesId),
      reversesId: r.reversesId ? String(r.reversesId) : undefined,
      reason: r.reason,
    };
  });
}

export async function listPayments(
  access: MoneyAccess,
  clientId: unknown,
  filters: PaymentFilters = {}
): Promise<Page<PaymentView> & { sum: number }> {
  await connect();
  const slices = await partIds(access, clientId);
  const and: Array<Record<string, unknown>> = [paymentScope(slices)];
  if (filters.payeeId) and.push({ payeeId: oid(filters.payeeId) });
  if (filters.projectId) and.push({ $or: [{ "allocations.projectId": oid(filters.projectId) }, { advanceProjectId: oid(filters.projectId) }] });
  if (filters.method) and.push({ method: filters.method });
  if (filters.from || filters.to) and.push({ date: { ...(filters.from ? { $gte: filters.from } : {}), ...(filters.to ? { $lte: filters.to } : {}) } });
  const match = { clientId: oid(clientId), $and: and };
  const p = pageOf(filters);

  const [rows, total] = await Promise.all([
    PayeePayment.find(match).sort({ date: -1, _id: -1 }).skip(p.skip).limit(p.limit).lean() as unknown as Promise<Array<Doc<IPayeePayment>>>,
    PayeePayment.countDocuments(match),
  ]);

  // The sum is of payments that stand: not reversals, not payments that were reversed
  const standing = (await PayeePayment.find({ ...match, reversesId: null, reversedBy: null }).select("payeeId amount allocations advanceProjectId").lean()) as unknown as Array<Doc<IPayeePayment>>;
  const payees = (await Payee.find({ _id: { $in: [...new Set(standing.map((s) => String(s.payeeId)))].map(oid) } }).select("type staffId").lean()) as unknown as Array<Doc<IPayee>>;
  const payeeById = new Map(payees.map((x) => [String(x._id), x]));
  const sum = standing.reduce((s, r) => {
    const payee = payeeById.get(String(r.payeeId));
    let part = payee && partFor(access, payee);
    if (part && filters.projectId) {
      // a site filter counts only that site's part
      const site = filters.projectId;
      part = { ...part, sites: part.sites === "all" ? [site] : part.sites.filter((x) => x === site) };
    }
    return s + visibleAmount(part, r);
  }, 0);
  return { ...asPage(await viewPayments(access, rows), total, p), sum };
}

/** One payment, if the caller may see (some of) it */
export async function paymentById(access: MoneyAccess, payment: Doc<IPayeePayment>): Promise<PaymentView | null> {
  const payee = (await Payee.findById(payment.payeeId).select("type staffId").lean()) as unknown as Doc<IPayee> | null;
  const part = payee && partFor(access, payee);
  if (!part || visibleAmount(part, payment) <= 0) return null;
  return (await viewPayments(access, [payment]))[0];
}

// ─── Payees ─────────────────────────────────────────────────────────────────

export interface PayeeView {
  id: string;
  type: string;
  name: string;
  phone?: string;
  upiId?: string;
  vendorId?: string;
  staffId?: string;
  mergedInto?: string;
}
export const payeeView = (p: Doc<IPayee>): PayeeView => ({
  id: String(p._id), type: p.type, name: p.name, phone: p.phone, upiId: p.upiId,
  vendorId: p.vendorId ? String(p.vendorId) : undefined,
  staffId: p.staffId ? String(p.staffId) : undefined,
  mergedInto: p.mergedInto ? String(p.mergedInto) : undefined,
});

export interface PayeeRow extends PayeeView {
  balance: MoneyTotals;
  /** paise due on bills whose pay-by date has passed */
  overdue: number;
  /** The earliest pay-by date among open bills (any date, past or future) */
  nextDue?: Date;
}

export async function listPayees(
  access: MoneyAccess,
  clientId: unknown,
  input: PageInput & { type?: "vendor" | "contractor"; q?: string; projectId?: string; sort?: "name" | "due" },
  now = new Date()
): Promise<Page<PayeeRow>> {
  await connect();
  const filter: Record<string, unknown> = payeeFilterOf(access, clientId, input.type);
  if (input.q?.trim()) filter.name = { $regex: escapeRegExp(input.q.trim()), $options: "i" };

  // A caller limited to some sites sees only the payees that have bills or payments there
  const slices = await partIds(access, clientId);
  const limited = slices.filter(({ part }) => part.sites !== "all");
  if (limited.length > 0) {
    const sites = [...new Set(limited.flatMap(({ part }) => (part.sites === "all" ? [] : part.sites)))].map(oid);
    const [billed, paid] = await Promise.all([
      Bill.distinct("payeeId", { clientId: oid(clientId), projectId: { $in: sites } }),
      PayeePayment.distinct("payeeId", { clientId: oid(clientId), $or: [{ "allocations.projectId": { $in: sites } }, { advanceProjectId: { $in: sites } }] }),
    ]);
    const seen = [...billed, ...paid];
    const unlimitedTypes = slices.filter(({ part }) => part.sites === "all").map(({ part }) => part.type);
    filter.$and = [{ $or: [{ _id: { $in: seen } }, ...(unlimitedTypes.length ? [{ type: { $in: unlimitedTypes } }] : [])] }];
  }

  const p = pageOf(input);
  let rows: Array<Doc<IPayee>>;
  const total = await Payee.countDocuments(filter);
  if (input.sort === "due") {
    // Biggest due first: the order depends on the balances, so work them out for every match first
    const all = (await Payee.find(filter).sort({ nameKey: 1, _id: 1 }).lean()) as unknown as Array<Doc<IPayee>>;
    const { byPayee } = await visibleBalances(access, clientId, { projectId: input.projectId, payeeIds: all.map((r) => r._id) });
    const dueOf = (r: Doc<IPayee>) => byPayee.get(String(r._id))?.due ?? 0;
    rows = all.sort((a, b) => dueOf(b) - dueOf(a)).slice(p.skip, p.skip + p.limit);
  } else {
    rows = (await Payee.find(filter).sort({ nameKey: 1, _id: 1 }).skip(p.skip).limit(p.limit).lean()) as unknown as Array<Doc<IPayee>>;
  }
  const { byPayee } = await visibleBalances(access, clientId, { projectId: input.projectId, payeeIds: rows.map((r) => r._id) });

  // Pay-by dates of the open bills on this page, within what the caller may see
  const open = (await Bill.find({
    clientId: oid(clientId), status: "open", payeeId: { $in: rows.map((r) => r._id) },
    ...(input.projectId ? { projectId: oid(input.projectId) } : {}), ...billScope(slices),
  }).lean()) as unknown as Array<Doc<IBill>>;
  const dates = await dueDates(open);
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const overdue = new Map<string, number>();
  const nextDue = new Map<string, Date>();
  for (const b of open) {
    const date = dates.get(String(b._id));
    if (!date) continue;
    const key = String(b.payeeId);
    if (+date < today) overdue.set(key, (overdue.get(key) ?? 0) + (b.total - b.discount - b.held - b.paid));
    const old = nextDue.get(key);
    if (!old || date < old) nextDue.set(key, date);
  }
  const items = rows.map((r) => ({
    ...payeeView(r),
    balance: byPayee.get(String(r._id)) ?? emptyTotals(),
    overdue: overdue.get(String(r._id)) ?? 0,
    nextDue: nextDue.get(String(r._id)),
  }));
  return asPage(items, total, p);
}

export interface BillView {
  id: string;
  projectId: string;
  projectName?: string;
  kind: string;
  billNo?: string;
  billDate: Date;
  total: number;
  discount: number;
  held: number;
  paid: number;
  due: number;
  status: string;
  itemCount: number;
  photos: string[];
  discountReason?: string;
}

export interface SiteDue {
  projectId: string;
  projectName?: string;
  billed: number;
  paid: number;
  due: number;
}
export interface MaterialBought {
  name: string;
  unit?: string;
  qty: number;
  amount: number;
}
/** What one site's open material bills can be paid through today: the stock batches they cover */
export interface PayTarget {
  projectId: string;
  projectName?: string;
  due: number;
  batchIds: string[];
}

export async function payeeAccount(
  access: MoneyAccess,
  clientId: unknown,
  payee: Doc<IPayee>,
  input: { billPage?: unknown; paymentPage?: unknown; limit?: unknown }
): Promise<{
  payee: PayeeView;
  balance: MoneyTotals;
  dueBySite: SiteDue[];
  materials: MaterialBought[];
  payTargets: PayTarget[];
  bills: Page<BillView>;
  payments: Page<PaymentView> & { sum: number };
}> {
  const part = partFor(access, payee);
  if (!part) throw new MoneyError(404, "Payee not found.");
  const { byPayee } = await visibleBalances(access, clientId, { payeeIds: [payee._id] });
  const billMatch = {
    clientId: oid(clientId), payeeId: payee._id,
    ...(part.sites === "all" ? {} : { projectId: { $in: part.sites.map(oid) } }),
  };
  const bp = pageOf({ page: input.billPage, limit: input.limit });
  const [bills, billTotal] = await Promise.all([
    Bill.find(billMatch).sort({ billDate: -1, _id: -1 }).skip(bp.skip).limit(bp.limit).lean() as unknown as Promise<Array<Doc<IBill>>>,
    Bill.countDocuments(billMatch),
  ]);
  const projects = (await Projects.find({ _id: { $in: [...new Set(bills.map((b) => String(b.projectId)))].map(oid) } }).select("name").lean()) as unknown as Array<{ _id: Types.ObjectId; name?: string }>;
  const projectName = new Map(projects.map((x) => [String(x._id), x.name]));
  const billViews: BillView[] = bills.map((b) => ({
    id: String(b._id), projectId: String(b.projectId), projectName: projectName.get(String(b.projectId)), kind: b.kind, billNo: b.billNo,
    billDate: b.billDate, total: b.total, discount: b.discount, held: b.held, paid: b.paid,
    due: b.status === "open" ? b.total - b.discount - b.held - b.paid : 0,
    status: b.status, itemCount: (b.items ?? []).length, photos: b.photos ?? [], discountReason: b.discountReason,
  }));
  const payments = await listPayments(access, clientId, { payeeId: String(payee._id), page: input.paymentPage, limit: input.limit });

  // The whole account (not one page): by site, the materials bought, and what can be paid per site
  const counted = { $in: ["$status", ["open", "paid"]] };
  const [siteRows, materialRows, openBills] = await Promise.all([
    Bill.aggregate([
      { $match: billMatch },
      {
        $group: {
          _id: "$projectId",
          billed: { $sum: { $cond: [counted, "$total", 0] } },
          paid: { $sum: { $cond: [counted, "$paid", 0] } },
          due: { $sum: { $cond: [{ $eq: ["$status", "open"] }, { $subtract: [{ $subtract: ["$total", "$discount"] }, { $add: ["$held", "$paid"] }] }, 0] } },
        },
      },
    ]) as Promise<Array<{ _id: Types.ObjectId; billed: number; paid: number; due: number }>>,
    Bill.aggregate([
      { $match: { ...billMatch, status: { $in: ["open", "paid"] } } },
      { $unwind: "$items" },
      { $group: { _id: { name: "$items.name", unit: "$items.unit" }, qty: { $sum: { $ifNull: ["$items.qty", 0] } }, amount: { $sum: "$items.amount" } } },
      { $sort: { amount: -1 } },
    ]) as Promise<Array<{ _id: { name: string; unit?: string }; qty: number; amount: number }>>,
    Bill.find({ ...billMatch, status: "open", kind: "material" }).select("projectId total discount held paid items.batchId").lean() as unknown as Promise<Array<Doc<IBill>>>,
  ]);
  const names = new Map<string, string | undefined>(projectName);
  const missing = siteRows.map((r) => String(r._id)).filter((i) => !names.has(i));
  if (missing.length) {
    const more = (await Projects.find({ _id: { $in: missing.map(oid) } }).select("name").lean()) as unknown as Array<{ _id: Types.ObjectId; name?: string }>;
    more.forEach((x) => names.set(String(x._id), x.name));
  }
  const dueBySite: SiteDue[] = siteRows
    .map((r) => ({ projectId: String(r._id), projectName: names.get(String(r._id)), billed: r.billed, paid: r.paid, due: r.due }))
    .sort((a, b) => b.due - a.due);
  const materials: MaterialBought[] = materialRows.map((r) => ({ name: r._id.name, unit: r._id.unit, qty: r.qty, amount: r.amount }));
  const targets = new Map<string, PayTarget>();
  for (const b of openBills) {
    const key = String(b.projectId);
    const t = targets.get(key) ?? { projectId: key, projectName: names.get(key), due: 0, batchIds: [] };
    t.due += b.total - b.discount - b.held - b.paid;
    for (const i of b.items ?? []) if (i.batchId && !t.batchIds.includes(String(i.batchId))) t.batchIds.push(String(i.batchId));
    targets.set(key, t);
  }
  const payTargets = [...targets.values()].filter((t) => t.due > 0 && t.batchIds.length > 0).sort((a, b) => b.due - a.due);
  return { payee: payeeView(payee), balance: byPayee.get(String(payee._id)) ?? emptyTotals(), dueBySite, materials, payTargets, bills: asPage(billViews, billTotal, bp), payments };
}

/** Owner or admin: name, phone and UPI id */
export async function updatePayee(
  payee: Doc<IPayee>,
  patch: { name?: unknown; phone?: unknown; upiId?: unknown }
): Promise<Doc<IPayee>> {
  const set: Record<string, unknown> = {};
  if (patch.name !== undefined) {
    const name = typeof patch.name === "string" ? patch.name.trim().replace(/\s+/g, " ") : "";
    if (!name) throw new MoneyError(400, "A name is required.");
    if (name.length > 200) throw new MoneyError(400, "The name is too long.");
    const clash = await Payee.exists({ clientId: payee.clientId, type: payee.type, nameKey: nameKeyOf(name), _id: { $ne: payee._id } });
    if (clash) throw new MoneyError(409, "Another one has this name. Merge them instead.");
    set.name = name;
    set.nameKey = nameKeyOf(name);
  }
  for (const key of ["phone", "upiId"] as const) {
    if (patch[key] === undefined) continue;
    const value = typeof patch[key] === "string" ? (patch[key] as string).trim() : "";
    if (value.length > 100) throw new MoneyError(400, `The ${key === "phone" ? "phone number" : "UPI id"} is too long.`);
    set[key] = value || undefined;
  }
  if (Object.keys(set).length === 0) return payee;
  const unset = Object.fromEntries(Object.entries(set).filter(([, v]) => v === undefined).map(([k]) => [k, ""]));
  const values = Object.fromEntries(Object.entries(set).filter(([, v]) => v !== undefined));
  const updated = await Payee.findOneAndUpdate(
    { _id: payee._id },
    { ...(Object.keys(values).length ? { $set: values } : {}), ...(Object.keys(unset).length ? { $unset: unset } : {}) },
    { new: true }
  ).lean();
  return updated as unknown as Doc<IPayee>;
}

/**
 * Owner or admin: joins a typed vendor into another vendor. Its bills and payments move to the
 * other one in one transaction, so nothing is lost or counted twice; the name stays reserved and
 * points to the other vendor, so a purchase typed with the old name lands on it too.
 */
export async function mergePayees(from: Doc<IPayee>, intoId: unknown): Promise<Doc<IPayee>> {
  if (!Types.ObjectId.isValid(String(intoId ?? ""))) throw new MoneyError(400, "Say which vendor to join it into.");
  const into = (await Payee.findOne({ _id: oid(intoId), clientId: from.clientId }).lean()) as Doc<IPayee> | null;
  if (!into) throw new MoneyError(404, "The vendor to join into was not found.");
  if (String(into._id) === String(from._id)) throw new MoneyError(400, "A vendor can't be joined into itself.");
  if (from.type !== "vendor" || into.type !== "vendor") throw new MoneyError(409, "Only vendors can be joined.");
  if (from.vendorId || from.staffId) throw new MoneyError(409, "A shop on Xsite can't be joined into another vendor. Join the typed name into the shop instead.");
  if (from.mergedInto || into.mergedInto) throw new MoneyError(409, "One of them was already joined into another.");

  await connect();
  return requireTransaction(async (session) => {
    const claimed = await Payee.updateOne({ _id: from._id, mergedInto: null }, { $set: { mergedInto: into._id } }, { session });
    if (claimed.modifiedCount !== 1) throw new MoneyError(409, "This vendor was just joined into another.");
    // Raw updates: only the account the entries belong to changes, not a rupee, date or bill
    await Bill.collection.updateMany({ clientId: from.clientId, payeeId: from._id }, { $set: { payeeId: into._id, updatedAt: new Date() } }, { session });
    await PayeePayment.collection.updateMany({ clientId: from.clientId, payeeId: from._id }, { $set: { payeeId: into._id } }, { session });
    return { ...from, mergedInto: into._id };
  });
}

// ─── Equipment and other costs (P5: read only, paid on the day entered) ─────

export interface OtherCostView {
  id: string;
  kind: "equipment" | "other";
  title: string;
  projectId: string;
  /** paise */
  amount: number;
  date: Date;
}

export async function otherCosts(
  clientId: unknown,
  sites: Sites,
  filters: PageInput & { projectId?: string; from?: Date; to?: Date }
): Promise<Page<OtherCostView> & { sum: number }> {
  await connect();
  let projectIds = ((await Projects.find({ clientId: oid(clientId) }).select("_id").lean()) as unknown as Array<{ _id: Types.ObjectId }>).map((x) => x._id);
  if (sites !== "all") projectIds = projectIds.filter((i) => sites.includes(String(i)));
  if (filters.projectId) projectIds = projectIds.filter((i) => String(i) === filters.projectId);
  const range = (field: string) => (filters.from || filters.to ? { [field]: { ...(filters.from ? { $gte: filters.from } : {}), ...(filters.to ? { $lte: filters.to } : {}) } } : {});
  const equipmentMatch = { projectId: { $in: projectIds }, status: { $ne: "cancelled" }, ...range("usageDate") };
  const otherMatch = { projectId: { $in: projectIds }, status: { $ne: "cancelled" }, ...range("addedAt") };
  const equipment = mongoose.connection.collection("equipment");
  const others = mongoose.connection.collection("othercosts");
  const p = pageOf(filters);
  const take = p.page * p.limit;
  const paise = (v: unknown) => Math.round((Number(v) || 0) * 100);

  const [eq, ot, eqCount, otCount, eqSum, otSum] = await Promise.all([
    equipment.find(equipmentMatch).sort({ usageDate: -1, _id: -1 }).limit(take).toArray(),
    others.find(otherMatch).sort({ addedAt: -1, _id: -1 }).limit(take).toArray(),
    equipment.countDocuments(equipmentMatch),
    others.countDocuments(otherMatch),
    equipment.aggregate([{ $match: equipmentMatch }, { $group: { _id: null, t: { $sum: "$totalCost" } } }]).toArray(),
    others.aggregate([{ $match: otherMatch }, { $group: { _id: null, t: { $sum: "$amount" } } }]).toArray(),
  ]);
  const merged: OtherCostView[] = [
    ...eq.map((e) => ({ id: String(e._id), kind: "equipment" as const, title: String(e.type ?? e.category ?? "Equipment"), projectId: String(e.projectId), amount: paise(e.totalCost), date: (e.usageDate ?? e.createdAt) as Date })),
    ...ot.map((o) => ({ id: String(o._id), kind: "other" as const, title: String(o.title ?? "Other cost"), projectId: String(o.projectId), amount: paise(o.amount), date: (o.addedAt ?? o.createdAt) as Date })),
  ].sort((a, b) => +new Date(b.date) - +new Date(a.date) || b.id.localeCompare(a.id));
  const sum = paise(eqSum[0]?.t) + paise(otSum[0]?.t);
  return { ...asPage(merged.slice(p.skip, p.skip + p.limit), eqCount + otCount, p), sum };
}
type Sites = "all" | string[];

export { PAYMENT_METHODS };
