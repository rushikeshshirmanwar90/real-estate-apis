// Step 11: move old data into Bill and PayeePayment. Never run on real data from
// the code assistant: it is run by the owner, on a backup first (scripts/migrate-payments.ts).
//
// Safe to run again: every bill has a `sourceKey` and every payment a `requestId`, and
// what already exists (made by the live mirror, mirror.ts, or by an earlier run) is
// counted first, so only the missing part is made. A dry run (`apply: false`) writes nothing.
//
// Rules of the move:
//  - stock batch  -> bill of what the batch cost (`billOf`) that no bill covers yet (`migrate:batch:<id>`);
//    what was paid and no payment covers yet -> payments: the partnership account's lines
//    (they have dates) first, the rest as one "old payment". Stock moved in (bill 0) has no bill.
//  - a batch with no payment status (older purchases never tracked) is NOT moved: it is
//    listed, because a bill with nothing paid would invent a due.
//  - shop order (partly or fully received) -> bill of what arrived, delivery included, minus
//    receipts already billed (`migrate:order:<id>`); its payment history -> payments.
//  - contract -> one "Opening work" bill, waiting for the owner to confirm, of the higher of
//    work logged (`usedAmount`) and amount paid; each payment -> a payment kept ahead on the
//    site, with the same `requestId` the live mirror uses, so it is never made twice.
//  - nothing is merged, closed or invented: similar vendor names, promises whose batch is gone,
//    imported dues with no promise, orders that no longer match their site, and dues of
//    deleted batches are only listed.
import mongoose, { Types } from "mongoose";
import connect from "@/lib/db";
import { Projects } from "@/lib/models/Project";
import * as staffModels from "@/lib/models/users/Staff";
import { Bill, type IBill, type IBillItem } from "@/lib/models/Xsite/Bill";
import * as contractorModels from "@/lib/models/Xsite/Contractor";
import { MaterialActivity } from "@/lib/models/Xsite/materials-activity";
import { MaterialOrder } from "@/lib/models/Xsite/MaterialOrder";
import { PartnershipTransaction } from "@/lib/models/Xsite/PartnershipTransaction";
import { PaymentCommitment } from "@/lib/models/Xsite/PaymentCommitment";
import { Payee, nameKeyOf } from "@/lib/models/Xsite/Payee";
import { PayeePayment, PAYMENT_METHODS, type PaymentMethod } from "@/lib/models/Xsite/PayeePayment";
import { Vendor } from "@/lib/models/Xsite/Vendor";
import { billOf, dueOf as batchDueOf, type StoredBatch } from "@/lib/services/materialStock";
import { BILLED_STATUSES, orderMoney } from "@/lib/services/vendorPayments";
import { createBill, recordPayment } from "./index";
import { ensurePayee, materialKeyOf, NO_VENDOR, systemActor } from "./mirror";
import type { Model } from "mongoose";

type Id = string | Types.ObjectId;
type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- stored documents

const { Contractor } = contractorModels as unknown as { Contractor: Model<Row> };
const { Staff } = staffModels as unknown as { Staff: Model<{ firstName?: string; lastName?: string }> };

const paise = (rupees: unknown) => Math.round((Number(rupees) || 0) * 100);
const oid = (v: Id) => new Types.ObjectId(String(v));
const dueOfBill = (b: Pick<IBill, "total" | "discount" | "held" | "paid">) => b.total - b.discount - b.held - b.paid;

export interface MigrationOptions {
  /** false (the default): nothing is written */
  apply?: boolean;
  clientId?: Id;
  projectId?: Id;
  log?: (message: string) => void;
}

interface Totals {
  billed: number;
  paid: number;
}

export interface ProjectComparison {
  projectId: string;
  projectName: string;
  /** From the stock batches (paise) */
  old: Totals & { due: number };
  /** Bills and payments for material and shop orders, after the move (paise) */
  new: Totals;
  differences: Array<{ kind: string; billed: number; paid: number; note: string }>;
  /** What no difference above explains. Must be 0; if not, look at this project */
  unexplained: Totals;
}

export interface MigrationReport {
  apply: boolean;
  created: { payees: number; bills: number; payments: number };
  projects: ProjectComparison[];
  /** Listed only, for the owner (nothing is changed for them) */
  check: {
    batchesWithoutPaymentInfo: Array<{ projectName: string; batchId: string; name: string; vendor?: string; amount: number }>;
    paidMoreThanBilled: Array<{ source: string; amount: number }>;
    orphanPromises: Array<{ promiseId: string; label: string; vendor?: string; projectName?: string; amountDue: number; commitmentDate?: Date }>;
    importDuesWithoutPromise: Array<{ projectName: string; batchId: string; name: string; due: number }>;
    ordersNoLongerMatching: Array<{ orderNo: string; reason?: string }>;
    similarVendorNames: Array<{ clientId: string; names: string[] }>;
    contractsToConfirm: Array<{ contractId: string; projectName: string; contractor: string; opening: number; paid: number }>;
  };
}

// ─── Similar vendor names ───────────────────────────────────────────────────

const NOISE = /\b(traders?|enterprises?|pvt|ltd|private|limited|co|company|and|sons?|stores?|suppliers?|agency|agencies)\b/g;
const looseKey = (name: string) =>
  nameKeyOf(name)
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(NOISE, " ")
    .replace(/\s+/g, "")
    .replace(/s$/, "");

const within1 = (a: string, b: string) => {
  if (Math.abs(a.length - b.length) > 1 || a.length < 5) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
    } else {
      if (++edits > 1) return false;
      if (a.length > b.length) i++;
      else if (a.length < b.length) j++;
      else {
        i++;
        j++;
      }
    }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
};

/** Groups of names that may be one vendor ("Shree Trader", "Shree Traders"). Never merged automatically. */
export function similarNames(names: string[]): string[][] {
  const unique = [...new Set(names)];
  const groups: string[][] = [];
  const used = new Set<string>();
  for (const a of unique) {
    if (used.has(a)) continue;
    const group = [a];
    for (const b of unique) {
      if (b === a || used.has(b)) continue;
      const ka = looseKey(a);
      const kb = looseKey(b);
      if (ka && kb && (ka === kb || within1(ka, kb))) group.push(b);
    }
    if (group.length > 1) {
      group.forEach((n) => used.add(n));
      groups.push(group);
    }
  }
  return groups;
}

// ─── The move ───────────────────────────────────────────────────────────────

export async function migratePayments(options: MigrationOptions = {}): Promise<MigrationReport> {
  await connect();
  const apply = options.apply === true;
  const log = options.log ?? (() => undefined);
  const report: MigrationReport = {
    apply,
    created: { payees: 0, bills: 0, payments: 0 },
    projects: [],
    check: {
      batchesWithoutPaymentInfo: [],
      paidMoreThanBilled: [],
      orphanPromises: [],
      importDuesWithoutPromise: [],
      ordersNoLongerMatching: [],
      similarVendorNames: [],
      contractsToConfirm: [],
    },
  };

  const projectFilter: Record<string, unknown> = {};
  if (options.clientId) projectFilter.clientId = oid(options.clientId);
  if (options.projectId) projectFilter._id = oid(options.projectId);
  const projects = (await Projects.find(projectFilter).select("name clientId createdAt MaterialAvailable").lean()) as Row[];

  const plannedPayees = new Set<string>();
  const payeeFor = async (clientId: Id, type: "vendor" | "contractor", name: string, link: { vendorId?: Id; staffId?: Id } = {}) => {
    const cleanName = name.trim() || NO_VENDOR;
    const linked = link.staffId ? { staffId: oid(link.staffId) } : link.vendorId ? { vendorId: oid(link.vendorId) } : null;
    const existing = (await Payee.findOne({
      clientId: oid(clientId),
      type,
      ...(linked ?? { nameKey: nameKeyOf(cleanName) }),
    }).lean()) as Row | null;
    const byName = existing ?? ((await Payee.findOne({ clientId: oid(clientId), type, nameKey: nameKeyOf(cleanName) }).lean()) as Row | null);
    if (byName) return apply ? ensurePayee(clientId, type, cleanName, link) : (byName._id as Types.ObjectId);
    const key = `${clientId}|${type}|${nameKeyOf(cleanName)}`;
    if (!apply) {
      if (!plannedPayees.has(key)) {
        plannedPayees.add(key);
        report.created.payees++;
      }
      return null;
    }
    const id = await ensurePayee(clientId, type, cleanName, link);
    report.created.payees++;
    return id;
  };

  /** Payments an earlier run made for this source: they are counted in `paid` already, so they are never made again */
  const usedRequestIds = async (clientId: Id, prefix: string): Promise<Set<string>> =>
    new Set(
      ((await PayeePayment.find({ clientId: oid(clientId), requestId: { $regex: `^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}` } })
        .select("requestId")
        .lean()) as unknown as Row[]).map((p) => String(p.requestId))
    );

  /** Puts `amount` of payments against bills (existing ones first, oldest first) and returns what was placed */
  const settle = async (input: {
    clientId: Id;
    payeeId: Types.ObjectId | null;
    capacity: Array<{ billId: Types.ObjectId | null; due: number }>;
    entries: Array<{ amount: number; date?: Date; note?: string; method?: PaymentMethod; reference?: string; requestId: string }>;
    source: string;
  }): Promise<{ placed: number; left: number }> => {
    let placed = 0;
    let left = 0;
    const room = input.capacity.map((c) => ({ ...c }));
    for (const entry of input.entries) {
      let remaining = entry.amount;
      const allocations: Array<{ billId: Types.ObjectId; amount: number }> = [];
      let planned = 0;
      for (const r of room) {
        if (remaining <= 0) break;
        const part = Math.min(remaining, r.due);
        if (part <= 0) continue;
        r.due -= part;
        remaining -= part;
        planned += part;
        if (r.billId) allocations.push({ billId: r.billId, amount: part });
      }
      if (remaining > 0) left += remaining;
      if (planned <= 0) continue;
      placed += planned;
      report.created.payments++;
      if (apply && input.payeeId) {
        await recordPayment({
          clientId: input.clientId,
          payeeId: input.payeeId,
          amount: planned,
          method: entry.method ?? "other",
          date: entry.date,
          note: entry.note,
          reference: entry.reference,
          allocations,
          requestId: entry.requestId,
          mirror: true,
          actor: systemActor(undefined, input.clientId),
        });
      }
    }
    if (left > 0) report.check.paidMoreThanBilled.push({ source: input.source, amount: left });
    return { placed, left };
  };

  const makeBill = async (input: Omit<Parameters<typeof createBill>[0], "payeeId"> & { payeeId: Types.ObjectId | null }) => {
    report.created.bills++;
    if (!apply || !input.payeeId) return null;
    const { bill } = await createBill({ ...input, payeeId: input.payeeId });
    return bill._id;
  };

  for (const project of projects) {
    const clientId = project.clientId as Types.ObjectId;
    const projectName = String(project.name ?? "");
    const batches = (project.MaterialAvailable ?? []) as StoredBatch[] & Row[];
    const orders = (await MaterialOrder.find({ projectId: project._id }).lean()) as unknown as Row[];
    const orderBatchIds = new Set<string>([
      ...orders.flatMap((o) => (o.materialBatchIds ?? []).map(String)),
      ...batches.filter((b: Row) => b.orderId).map((b: Row) => String(b._id)),
    ]);
    const existingBills = (await Bill.find({
      projectId: project._id,
      kind: { $in: ["material", "shop_order"] },
      status: { $ne: "void" },
    }).lean()) as unknown as Array<IBill & { _id: Types.ObjectId }>;
    const activities = (await MaterialActivity.find({ projectId: String(project._id), activity: "imported" })
      .sort({ date: 1 })
      .select("date materials.name materials.unit materials.contractor_name")
      .lean()) as unknown as Row[];

    const added = { billed: 0, paid: 0 };
    const orderLeftover: number[] = [];
    let noInfoBilled = 0;
    let unplacedPaid = 0;

    // ── A. Stock batches (not shop orders') ─────────────────────────────────
    for (const batch of batches as Row[]) {
      const id = String(batch._id);
      if (orderBatchIds.has(id)) continue;
      const total = paise(billOf(batch as StoredBatch));
      if (total <= 0) continue;
      const mine = existingBills.filter((b) => (b.items ?? []).some((i) => String(i.batchId) === id));
      const billed = mine.reduce((s, b) => s + b.total, 0);
      const hasStatus = batch.paymentStatus !== undefined && batch.paymentStatus !== null;
      if (!hasStatus && mine.length === 0) {
        noInfoBilled += total;
        report.check.batchesWithoutPaymentInfo.push({
          projectName, batchId: id, name: String(batch.name), vendor: batch.contractor_name || undefined, amount: total,
        });
        continue;
      }
      const vendorName = String(batch.contractor_name ?? "").trim() || NO_VENDOR;
      const payeeId = mine[0]?.payeeId ?? (await payeeFor(clientId, "vendor", vendorName));
      const need = total - billed;
      const billDate =
        batch.billingDate ??
        activities.find((a) => (a.materials ?? []).some((m: Row) => m.name === batch.name && m.unit === batch.unit))?.date ??
        project.createdAt ??
        new Date(0);

      let openingId: Types.ObjectId | null = null;
      if (need > 0) {
        openingId = await makeBill({
          clientId,
          projectId: project._id,
          payeeId: payeeId as Types.ObjectId | null,
          kind: "material",
          total: need,
          items: [
            {
              name: String(batch.name), unit: batch.unit, materialKey: materialKeyOf(batch.name, batch.unit, batch.specs),
              amount: need, batchId: batch._id,
            } as IBillItem,
          ],
          billDate: new Date(billDate),
          photos: ((batch.billImages ?? []) as Row[]).map((i) => i.url).filter(Boolean),
          sourceKey: `migrate:batch:${id}`,
          actor: systemActor(undefined, clientId),
        });
        added.billed += need;
      }

      if (hasStatus) {
        const legacyPaid = paise(batch.amountPaid);
        const missing = legacyPaid - mine.reduce((s, b) => s + b.paid, 0);
        if (missing > 0) {
          // The partnership account has dated lines for payments made on partnership sites
          const lines = (await PartnershipTransaction.find({ status: "active", "source.entity": "material", "source.ids": id })
            .sort({ date: 1 })
            .lean()) as unknown as Row[];
          const used = await usedRequestIds(clientId, `migrate:batch:${id}:`);
          const entries: Array<{ amount: number; date?: Date; note?: string; requestId: string }> = [];
          let rest = missing;
          for (const l of lines) {
            if (rest <= 0) break;
            if (used.has(`migrate:batch:${id}:ledger:${l._id}`)) continue;
            const amount = Math.min(rest, paise(l.amount));
            if (amount > 0) {
              entries.push({ amount, date: l.date, note: l.partnerName ? `Paid by ${l.partnerName}` : l.paidFrom === "pool" ? "Paid from the pool" : undefined, requestId: `migrate:batch:${id}:ledger:${l._id}` });
              rest -= amount;
            }
          }
          if (rest > 0) entries.push({ amount: rest, date: new Date(billDate), note: "Old payment (date not recorded)", requestId: used.has(`migrate:batch:${id}:old`) ? `migrate:batch:${id}:old:${used.size + 1}` : `migrate:batch:${id}:old` });
          const capacity = [
            ...(openingId || (!apply && need > 0) ? [{ billId: openingId, due: need }] : []),
            ...mine.filter((b) => b.status === "open").map((b) => ({ billId: b._id, due: dueOfBill(b) })),
          ];
          const { placed } = await settle({ clientId, payeeId: payeeId as Types.ObjectId | null, capacity, entries, source: `${projectName}: ${batch.name} (${id})` });
          added.paid += placed;
          unplacedPaid += missing - placed;
        }
      }

      // R2b: an imported due has no promise date; listed for the owner, not invented
      if (batch.importId && batchDueOf(batch as StoredBatch) > 0) {
        const promise = await PaymentCommitment.exists({ entityType: "material", entityId: batch._id, status: { $ne: "resolved" } });
        if (!promise) report.check.importDuesWithoutPromise.push({ projectName, batchId: id, name: String(batch.name), due: paise(batchDueOf(batch as StoredBatch)) });
      }
    }

    // ── B. Shop orders that have arrived (in part or in full) ──────────────
    let orderBillsTotal = 0;
    let orderBillsPaid = 0;
    const billedOrders = orders.filter((o) => BILLED_STATUSES.includes(o.status));
    for (const order of billedOrders) {
      const orderId = String(order._id);
      const mine = existingBills.filter((b) => b.kind === "shop_order" && String(b.orderId) === orderId);
      const money = orderMoney(order as never);
      const need = money.billed - mine.reduce((s, b) => s + b.total, 0);
      if (order.siteMismatch) report.check.ordersNoLongerMatching.push({ orderNo: order.orderNo, reason: order.siteMismatch.reason });
      const vendor = (await Vendor.findById(order.vendorId).select("shopName").lean()) as { shopName?: string } | null;
      const payeeId = mine[0]?.payeeId ?? (await payeeFor(clientId, "vendor", vendor?.shopName ?? "Xsite shop", { vendorId: order.vendorId }));

      let openingId: Types.ObjectId | null = null;
      if (need > 0) {
        const here = ((order.materialBatchIds ?? []) as Id[]).map(String).filter((bid) => batches.some((b: Row) => String(b._id) === bid));
        const weights = here.map((bid) => paise(billOf(batches.find((b: Row) => String(b._id) === bid) as StoredBatch)) || 1);
        const sum = weights.reduce((a, b) => a + b, 0);
        const items: IBillItem[] = here.length
          ? here.map((bid, i) => {
              const b = batches.find((x: Row) => String(x._id) === bid) as Row;
              const amount = i === here.length - 1 ? need - weights.slice(0, -1).reduce((s, w) => s + Math.floor((need * w) / sum), 0) : Math.floor((need * weights[i]) / sum);
              return { name: String(b.name), unit: b.unit, materialKey: materialKeyOf(b.name, b.unit, b.specs), amount, batchId: b._id } as IBillItem;
            })
          : [{ name: `Order ${order.orderNo}`, amount: need } as IBillItem];
        openingId = await makeBill({
          clientId,
          projectId: order.projectId,
          payeeId: payeeId as Types.ObjectId | null,
          kind: "shop_order",
          orderId: order._id,
          total: need,
          items,
          billDate: order.deliveryProof?.receivedAt ?? order.updatedAt ?? new Date(0),
          sourceKey: `migrate:order:${orderId}`,
          actor: systemActor(undefined, clientId),
        });
        added.billed += need;
      }
      const billsTotal = money.billed;
      const paidBefore = mine.reduce((s, b) => s + b.paid, 0);
      let paidNow = 0;
      const missing = (order.payment?.amountPaid ?? 0) - paidBefore;
      if (missing > 0) {
        const history = ((order.payment?.history ?? []) as Row[]).slice().sort((a, b) => +new Date(a.at) - +new Date(b.at));
        const entries: Array<{ amount: number; date?: Date; note?: string; method?: PaymentMethod; reference?: string; requestId: string }> = [];
        const used = await usedRequestIds(clientId, `migrate:order:${orderId}:`);
        let rest = missing;
        history.forEach((h, n) => {
          if (rest <= 0 || used.has(`migrate:order:${orderId}:${n}`)) return;
          const amount = Math.min(rest, Number(h.amount) || 0);
          if (amount <= 0) return;
          entries.push({
            amount,
            date: h.at,
            note: [h.byName ? `Recorded by ${h.byName}` : "", h.note ?? ""].filter(Boolean).join(". ") || undefined,
            method: PAYMENT_METHODS.includes(h.method) ? h.method : "other",
            requestId: `migrate:order:${orderId}:${n}`,
          });
          rest -= amount;
        });
        if (rest > 0) entries.push({ amount: rest, date: order.updatedAt, note: "Old payment (history not recorded)", requestId: used.has(`migrate:order:${orderId}:old`) ? `migrate:order:${orderId}:old:${used.size + 1}` : `migrate:order:${orderId}:old` });
        const capacity = [
          ...(openingId || (!apply && need > 0) ? [{ billId: openingId, due: need }] : []),
          ...mine.filter((b) => b.status === "open").map((b) => ({ billId: b._id, due: dueOfBill(b) })),
        ];
        const { placed } = await settle({ clientId, payeeId: payeeId as Types.ObjectId | null, capacity, entries, source: `Order ${order.orderNo}` });
        added.paid += placed;
        paidNow = placed;
      }
      orderBillsTotal += billsTotal;
      orderBillsPaid += paidBefore + paidNow;
      orderLeftover.push(0);
    }

    // ── C. Contracts ────────────────────────────────────────────────────────
    const contracts = (await Contractor.find({ projectId: project._id }).lean()) as unknown as Row[];
    for (const c of contracts) {
      const staff = (await Staff.findById(c.staffId).select("firstName lastName").lean()) as { firstName?: string; lastName?: string } | null;
      const name = `${staff?.firstName ?? ""} ${staff?.lastName ?? ""}`.trim() || "Contractor";
      const payeeId = await payeeFor(clientId, "contractor", name, { staffId: c.staffId });
      const payments = (c.payments ?? []) as Row[];
      const wanted = payments.map((p) => ({ p, requestId: `contractor:${String(c._id)}:${String(p._id)}` }));
      const have = new Set(
        ((await PayeePayment.find({ clientId, requestId: { $in: wanted.map((w) => w.requestId) } }).select("requestId").lean()) as unknown as Row[]).map((x) => x.requestId)
      );
      for (const w of wanted) {
        if (have.has(w.requestId)) continue;
        report.created.payments++;
        if (apply && payeeId) {
          await recordPayment({
            clientId, payeeId, amount: paise(w.p.amount), method: "other", date: w.p.paymentDate, note: w.p.notes || undefined,
            reference: "Method not recorded", skipBills: true, asAdvance: true, advanceProjectId: project._id,
            requestId: w.requestId, mirror: true, actor: systemActor(undefined, clientId),
          });
        }
      }
      const opening = Math.max(paise(c.usedAmount), paise(payments.reduce((s, p) => s + (Number(p.amount) || 0), 0)));
      const sourceKey = `migrate:contract:${String(c._id)}`;
      const hasOpening = await Bill.exists({ clientId, sourceKey });
      if (opening > 0 && !hasOpening) {
        await makeBill({
          clientId, projectId: project._id, payeeId, kind: "work", contractId: c._id, total: opening,
          items: [{ name: `Opening work: ${c.contractType ?? "contract"}`, amount: opening } as IBillItem],
          billDate: c.createdAt ?? new Date(0), sourceKey, actor: systemActor(undefined, clientId),
        });
        report.check.contractsToConfirm.push({ contractId: String(c._id), projectName, contractor: name, opening, paid: paise(payments.reduce((s, p) => s + (Number(p.amount) || 0), 0)) });
      }
    }

    // ── D. Compare old and new for this project ─────────────────────────────
    const oldBilled = batches.reduce((s: number, b: Row) => s + paise(billOf(b as StoredBatch)), 0);
    const oldPaid = batches.reduce((s: number, b: Row) => s + (b.paymentStatus != null ? paise(b.amountPaid) : 0), 0);
    const oldDue = batches.reduce((s: number, b: Row) => s + paise(batchDueOf(b as StoredBatch)), 0);
    const batchBillOfOrders = batches.filter((b: Row) => orderBatchIds.has(String(b._id)));
    const orderBatchesBilled = batchBillOfOrders.reduce((s: number, b: Row) => s + paise(billOf(b as StoredBatch)), 0);
    const orderBatchesPaid = batchBillOfOrders.reduce((s: number, b: Row) => s + (b.paymentStatus != null ? paise(b.amountPaid) : 0), 0);
    const unexistingOrderBills = existingBills.filter((b) => b.kind === "shop_order" && !billedOrders.some((o) => String(o._id) === String(b.orderId)));

    const newBilled = existingBills.reduce((s, b) => s + b.total, 0) + added.billed;
    const newPaid = existingBills.reduce((s, b) => s + b.paid, 0) + added.paid;
    // Order bills counted in the comparison are those of billed orders (plus any made for others by the live mirror)
    const differences: ProjectComparison["differences"] = [];
    const orderDiffBilled = orderBillsTotal + unexistingOrderBills.reduce((s, b) => s + b.total, 0) - orderBatchesBilled;
    const orderDiffPaid = orderBillsPaid + unexistingOrderBills.reduce((s, b) => s + b.paid, 0) - orderBatchesPaid;
    if (orderDiffBilled || orderDiffPaid) {
      differences.push({
        kind: "shop orders", billed: orderDiffBilled, paid: orderDiffPaid,
        note: "Order bills include the delivery charge and what the shop delivered; the site's stock holds only the material",
      });
    }
    if (noInfoBilled) {
      differences.push({ kind: "no payment info", billed: -noInfoBilled, paid: 0, note: "Stock saved without payment details is not moved (listed for the owner)" });
    }
    if (unplacedPaid) {
      differences.push({ kind: "paid above the bill", billed: 0, paid: -unplacedPaid, note: "Paid on the stock more than its bill; listed for the owner" });
    }
    const explained = differences.reduce((s, d) => ({ billed: s.billed + d.billed, paid: s.paid + d.paid }), { billed: 0, paid: 0 });
    report.projects.push({
      projectId: String(project._id),
      projectName,
      old: { billed: oldBilled, paid: oldPaid, due: oldDue },
      new: { billed: newBilled, paid: newPaid },
      differences,
      unexplained: { billed: newBilled - oldBilled - explained.billed, paid: newPaid - oldPaid - explained.paid },
    });
    log(`${projectName}: old ${oldBilled}/${oldPaid}, new ${newBilled}/${newPaid}`);
  }

  // ── E. Lists only ────────────────────────────────────────────────────────
  const db = mongoose.connection.db;
  if (db) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- a plain Node script
    const { listOrphanPromises } = require("../../../scripts/list-orphan-promises.js") as { listOrphanPromises: (db: unknown) => Promise<Row[]> };
    const scoped = options.clientId ? (await listOrphanPromises(db)).filter((p) => String(p.clientId) === String(options.clientId)) : await listOrphanPromises(db);
    report.check.orphanPromises = scoped.map((p) => ({
      promiseId: String(p._id), label: p.entityLabel, vendor: p.vendorName, projectName: p.projectName,
      amountDue: paise(p.amountDue), commitmentDate: p.commitmentDate,
    }));
  }
  const vendorPayees = (await Payee.find({ type: "vendor", mergedInto: null, ...(options.clientId ? { clientId: oid(options.clientId) } : {}) })
    .select("clientId name")
    .lean()) as unknown as Row[];
  const byClient = new Map<string, string[]>();
  for (const p of vendorPayees) byClient.set(String(p.clientId), [...(byClient.get(String(p.clientId)) ?? []), p.name]);
  for (const [clientId, names] of byClient) {
    for (const group of similarNames([...names, ...[...plannedPayees].filter((k) => k.startsWith(`${clientId}|vendor|`)).map((k) => k.split("|")[2])])) {
      report.check.similarVendorNames.push({ clientId, names: group });
    }
  }
  return report;
}
