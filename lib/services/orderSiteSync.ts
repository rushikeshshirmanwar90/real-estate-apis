import { Types } from "mongoose";
import { Projects } from "@/lib/models/Project";
import { MaterialOrder, type IPaymentEntry, type IPendingSitePayment } from "@/lib/models/Xsite/MaterialOrder";
import { acquireOrderLocks, OrderBusyError } from "@/lib/services/orderLock";
import {
  billOf,
  BATCH_STATE_FIELDS,
  dueOf,
  MONEY_SLACK,
  paymentStatusFor,
  retryOnConflict,
  type StoredBatch,
  type StoredProject,
  unchangedSince,
} from "@/lib/services/materialStock";
import { autoResolveCommitment, refreshCommitmentAmountIfActive } from "@/lib/services/paymentCommitmentService";
import { PushNotificationService } from "@/lib/services/pushNotificationService";
import { BILLED_STATUSES, orderMoney, rupees } from "@/lib/services/vendorPayments";
import { safeRedisDelCache, safeRedisKeysCache } from "@/lib/utils/redis-helpers";
import { logger } from "@/lib/utils/logger";

// Keeps a shop order's payments and its site batches' payments the same
// (payments-plane.md, Step 3A R3). Everything here runs while holding the
// order's payment lock (orderLock.ts), taken through withOrderLocks.
//
// Matched order: every batch in its materialBatchIds is still on the site with a
// payment status. Only then are the two sides compared, by difference:
//   goods paid on the order = its amountPaid, counted against the goods first
//                             and the delivery charge last
//   order → site (the copy): add what the order shows and the batches don't
//   site → order: add what the batches show and the order doesn't (site
//                 payments made before order sync existed)
// Unmatched orders are never guessed at: they are marked for Step 11, and only
// exact amounts move (a site payment reaches its order with what it applied).
//
// A site payment on order batches saves in three steps, so it is counted once
// even if the server stops between them:
//   1. the order gets a pending entry { id, amount, batches }
//   2. the batches get the payment and orderPaymentRef = id
//   3. the order adds the amount with a history entry carrying ref = id
// Step 3 is conditional on no history entry with that id. The next lock holder
// finishes a pending entry (step 2 happened) or drops it, after stamping the
// batches so the old request's step 2 can no longer succeed.

/** Less than a rupee apart is rounding between rupees on the site and paise on the order */
export const SYNC_SLACK = 100;

const toPaise = (rupeesValue: unknown) => Math.round((Number(rupeesValue) || 0) * 100);
const oid = (id: unknown) => new Types.ObjectId(String(id));

type SyncOrder = {
  _id: Types.ObjectId;
  orderNo: string;
  clientId: Types.ObjectId;
  vendorId: Types.ObjectId;
  projectId: Types.ObjectId;
  status: Parameters<typeof orderMoney>[0]["status"];
  items: Parameters<typeof orderMoney>[0]["items"];
  totals: Parameters<typeof orderMoney>[0]["totals"];
  payment?: { amountPaid?: number; history?: IPaymentEntry[]; pending?: IPendingSitePayment[] };
  materialBatchIds?: Types.ObjectId[];
  siteMismatch?: { reason?: string };
};
const ORDER_FIELDS = "orderNo clientId vendorId projectId status items totals payment materialBatchIds siteMismatch";

const readOrder = async (orderId: string) =>
  (await MaterialOrder.findById(orderId).select(ORDER_FIELDS).lean()) as unknown as SyncOrder | null;

/**
 * What the order owes for what has arrived (paise). orderMoney bills nothing
 * while the rest of a part delivery is on its way (status back to dispatched);
 * the site already has the first part, so it is billed here.
 */
export function orderOwes(o: Parameters<typeof orderMoney>[0]) {
  const arrived = (o.items ?? []).some((i) => (i.qtyDelivered ?? 0) > 0);
  return orderMoney(BILLED_STATUSES.includes(o.status) || !arrived ? o : { ...o, status: "partially_received" });
}

/** What the order bills and has been paid for its goods (paise), its delivery charge counted last */
export function orderGoodsMoney(o: Parameters<typeof orderMoney>[0]) {
  const money = orderOwes(o);
  const delivery = money.billed > 0 ? Math.min(o.totals?.delivery ?? 0, money.billed) : 0;
  const goodsBilled = money.billed - delivery;
  return { ...money, goodsBilled, goodsPaid: Math.min(money.paid, goodsBilled) };
}

interface SiteView {
  project: StoredProject | null;
  /** In the order's materialBatchIds order (oldest first) */
  batches: StoredBatch[];
  mismatch: string | null;
}

async function siteView(order: SyncOrder): Promise<SiteView> {
  const project = (await Projects.findById(order.projectId).select("name clientId MaterialAvailable").lean()) as StoredProject | null;
  const onSite = new Map((project?.MaterialAvailable ?? []).map((m) => [String(m._id), m]));
  const ids = (order.materialBatchIds ?? []).map(String);
  const batches = ids.map((id) => onSite.get(id)).filter((m): m is StoredBatch => !!m);
  const missing = ids.length - batches.length;
  const untracked = batches.filter((m) => m.paymentStatus == null).length;
  // Marked with this order but not listed on it: a receipt that never finished
  const strays = (project?.MaterialAvailable ?? []).filter((m) => m.orderId && String(m.orderId) === String(order._id) && !ids.includes(String(m._id))).length;
  const reasons = [
    missing ? `${missing} of its batches ${missing === 1 ? "is" : "are"} no longer on the site` : "",
    untracked ? `${untracked} of its batches ${untracked === 1 ? "was" : "were"} received without payment details` : "",
    strays ? "a receipt of it was not finished" : "",
  ].filter(Boolean);
  return { project, batches, mismatch: reasons.length ? reasons.join("; ") : null };
}

async function markMismatch(order: SyncOrder, reason: string) {
  if (order.siteMismatch?.reason === reason) return;
  await MaterialOrder.updateOne({ _id: order._id }, { $set: { siteMismatch: { reason, at: new Date() } } });
  logger.warn("Shop order doesn't match its site material; its payments aren't copied (Step 11)", {
    orderId: String(order._id),
    orderNo: order.orderNo,
    reason,
  });
}

async function clearMaterialCaches(projectId: unknown) {
  try {
    const keys = await safeRedisKeysCache(`material:${projectId}:*`);
    if (keys.length) await safeRedisDelCache(...keys);
    await safeRedisDelCache(`project:${projectId}`);
  } catch (error) {
    logger.warn("Cache invalidation failed after a shop order sync", { error: String(error) });
  }
}

export interface SyncResult {
  orderId: string;
  orderNo: string;
  clientId: string;
  projectId: string;
  projectName: string;
  matched: boolean;
  mismatch?: string;
  /** rupees the copy added to the site batches */
  copiedToSite: number;
  copied: { batchId: string; name: string; amount: number }[];
  /** paise added to the order from site payments it didn't show */
  addedToOrder: number;
}

/**
 * Brings one order and its site batches in line. Call it while holding the
 * order's lock. Throws when a write still conflicts after 3 tries.
 */
export async function syncOrderWithSite(orderId: string, by: { byName?: string } = {}): Promise<SyncResult | null> {
  type Step =
    | { kind: "none"; order: SyncOrder; view: SiteView }
    | { kind: "toSite"; order: SyncOrder; view: SiteView; updates: { batch: StoredBatch; amount: number; amountPaid: number; status: ReturnType<typeof paymentStatusFor> }[] }
    | { kind: "toOrder"; order: SyncOrder; view: SiteView; amount: number };

  const step = await retryOnConflict<Step | null>(async () => {
    const order = await readOrder(orderId);
    if (!order || !(order.materialBatchIds ?? []).length || orderOwes(order).billed <= 0) return null;
    const view = await siteView(order);
    if (view.mismatch || !view.project) return { kind: "none", order, view };

    const money = orderGoodsMoney(order);
    const sitePaid = view.batches.reduce((sum, b) => sum + toPaise(b.amountPaid), 0);
    const missingOnSite = money.goodsPaid - sitePaid;

    if (missingOnSite > SYNC_SLACK) {
      let left = missingOnSite / 100;
      const updates: { batch: StoredBatch; amount: number; amountPaid: number; status: ReturnType<typeof paymentStatusFor> }[] = [];
      for (const batch of view.batches) {
        if (left <= MONEY_SLACK) break;
        const due = dueOf(batch);
        if (due <= 0) continue;
        const amount = Math.round(Math.min(due, left) * 100) / 100;
        const amountPaid = Math.round(((Number(batch.amountPaid) || 0) + amount) * 100) / 100;
        updates.push({ batch, amount, amountPaid, status: paymentStatusFor(billOf(batch), amountPaid) });
        left -= amount;
      }
      if (updates.length === 0) return { kind: "none", order, view };
      const set: Record<string, unknown> = {};
      const arrayFilters: Record<string, unknown>[] = [];
      updates.forEach((u, i) => {
        set[`MaterialAvailable.$[b${i}].amountPaid`] = u.amountPaid;
        set[`MaterialAvailable.$[b${i}].paymentStatus`] = u.status;
        arrayFilters.push({ [`b${i}._id`]: u.batch._id });
      });
      // Only if none of these batches changed since read (rule G)
      const written = await Projects.updateOne(
        {
          _id: view.project._id,
          $and: updates.map((u) => ({ MaterialAvailable: { $elemMatch: unchangedSince(u.batch, BATCH_STATE_FIELDS) } })),
        },
        { $set: set },
        { arrayFilters }
      );
      if (written.matchedCount === 0) return "conflict";
      return { kind: "toSite", order, view, updates };
    }

    if (-missingOnSite > SYNC_SLACK) {
      const amount = Math.min(-missingOnSite, money.due);
      if (amount <= 0) return { kind: "none", order, view };
      const newPaid = money.paid + amount;
      const entry: IPaymentEntry = { amount, note: "Paid on the site's material page", at: new Date(), byName: by.byName ?? "Site payment" };
      const written = await MaterialOrder.updateOne(
        { _id: order._id, "payment.amountPaid": money.paid === 0 ? { $in: [0, null] } : money.paid },
        {
          $set: { "payment.amountPaid": newPaid, "payment.status": orderOwes({ ...order, payment: { amountPaid: newPaid } }).paymentStatus },
          $push: { "payment.history": entry },
        }
      );
      if (written.matchedCount === 0) return "conflict";
      return { kind: "toOrder", order, view, amount };
    }
    return { kind: "none", order, view };
  });
  if (!step) return null;

  const { order, view } = step;
  if (view.mismatch) await markMismatch(order, view.mismatch);

  const result: SyncResult = {
    orderId: String(order._id),
    orderNo: order.orderNo,
    clientId: String(order.clientId),
    projectId: String(order.projectId),
    projectName: String(view.project?.name ?? "the site"),
    matched: !view.mismatch && !!view.project,
    ...(view.mismatch ? { mismatch: view.mismatch } : {}),
    copiedToSite: 0,
    copied: [],
    addedToOrder: 0,
  };

  if (step.kind === "toSite") {
    result.copied = step.updates.map((u) => ({ batchId: String(u.batch._id), name: String(u.batch.name), amount: u.amount }));
    result.copiedToSite = Math.round(step.updates.reduce((s, u) => s + u.amount, 0) * 100) / 100;
    // Promises follow the new status, as the payment route does; their date is kept
    for (const u of step.updates) {
      try {
        if (u.status === "full") await autoResolveCommitment("material", String(u.batch._id), "paid_full");
        else await refreshCommitmentAmountIfActive("material", String(u.batch._id), dueOf({ ...u.batch, amountPaid: u.amountPaid }), billOf(u.batch));
      } catch (error) {
        logger.error("Promise update after a shop payment copy failed", { batchId: String(u.batch._id), error: String(error) });
      }
    }
    await clearMaterialCaches(order.projectId);
    logger.info("Shop order payments copied to its site batches", { orderId: result.orderId, amount: result.copiedToSite });
  }
  if (step.kind === "toOrder") {
    result.addedToOrder = step.amount;
    logger.info("Site payments added to their shop order", { orderId: result.orderId, amount: step.amount });
  }
  return result;
}

// ─── Site payments on order batches: counted once ───────────────────────────

/**
 * Adds a site payment to its order once: conditional on no history entry with
 * its id. Returns true when it was added now. Runs with or without the lock: the
 * batches already carry the payment, so the order must get it.
 */
export async function completeSitePayment(
  orderId: string,
  pending: { id: string; amount: number },
  by: { byUserId?: string; byName?: string } = {}
): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const order = await readOrder(orderId);
    if (!order) return false;
    const dropPending = () => MaterialOrder.updateOne({ _id: order._id }, { $pull: { "payment.pending": { id: pending.id } } });
    if ((order.payment?.history ?? []).some((h) => h.ref === pending.id)) {
      await dropPending();
      return false;
    }
    const paid = order.payment?.amountPaid ?? 0;
    const newPaid = Math.min(order.totals.grand, paid + pending.amount);
    const add = newPaid - paid;
    if (add <= 0) {
      await dropPending();
      return false;
    }
    const entry: IPaymentEntry = {
      amount: add,
      note: "Paid on the site's material page",
      at: new Date(),
      ...(by.byUserId && Types.ObjectId.isValid(by.byUserId) ? { byUserId: oid(by.byUserId) } : {}),
      byName: by.byName ?? "Site payment",
      ref: pending.id,
    };
    const written = await MaterialOrder.updateOne(
      { _id: order._id, "payment.amountPaid": paid === 0 ? { $in: [0, null] } : paid, "payment.history.ref": { $ne: pending.id } },
      {
        $set: { "payment.amountPaid": newPaid, "payment.status": orderOwes({ ...order, payment: { amountPaid: newPaid } }).paymentStatus },
        $push: { "payment.history": entry },
        $pull: { "payment.pending": { id: pending.id } },
      }
    );
    if (written.modifiedCount === 1) return true;
  }
  throw new Error(`Couldn't add the site payment to order ${orderId}; the next payment on it will.`);
}

/** Finishes or drops the site payments a stopped request left on this order. Call it holding the lock. */
export async function finishPendingPayments(orderId: string): Promise<void> {
  const order = (await MaterialOrder.findById(orderId).select("payment.pending").lean()) as { payment?: { pending?: IPendingSitePayment[] } } | null;
  for (const p of order?.payment?.pending ?? []) {
    const ids = (p.batchIds ?? []).map(String);
    const reachedBatches = async () => {
      const project = (await Projects.findById(p.projectId).select("MaterialAvailable._id MaterialAvailable.orderPaymentRef").lean()) as StoredProject | null;
      return (project?.MaterialAvailable ?? []).some((m) => ids.includes(String(m._id)) && m.orderPaymentRef === p.id);
    };
    if (!(await reachedBatches())) {
      // Stamp the batches first, so the old request's batch write (which checks
      // orderPaymentRef) can't succeed after the entry is dropped
      await Projects.updateOne(
        { _id: p.projectId },
        { $set: { "MaterialAvailable.$[b].orderPaymentRef": `void:${p.id}` } },
        { arrayFilters: [{ "b._id": { $in: ids.map(oid) }, "b.orderPaymentRef": { $ne: p.id } }] }
      );
      if (!(await reachedBatches())) {
        await MaterialOrder.updateOne({ _id: oid(orderId) }, { $pull: { "payment.pending": { id: p.id } } });
        logger.warn("Dropped a site payment that never reached its batches", { orderId, paymentId: p.id });
        continue;
      }
    }
    const added = await completeSitePayment(orderId, p, { byName: "Site payment" });
    logger.warn("Finished a site payment left half-saved", { orderId, paymentId: p.id, added });
  }
}

/** Runs fn holding the orders' locks, after finishing any half-saved site payment on them */
export async function withOrderLocks<T>(orderIds: string[], fn: (token: string) => Promise<T>): Promise<T> {
  const locks = await acquireOrderLocks(orderIds);
  try {
    for (const id of locks.orderIds) await finishPendingPayments(id);
    return await fn(locks.token);
  } finally {
    await locks.release().catch((error) => logger.error("Releasing order locks failed", { error: String(error) }));
  }
}

// ─── Messages ───────────────────────────────────────────────────────────────

export const unmatchedWarning = (r: Pick<SyncResult, "orderNo" | "projectName">) =>
  `Order ${r.orderNo} no longer matches ${r.projectName}'s material, so payments made through the shop account aren't shown there. Check the shop account before paying this material on the site.`;

export const copiedNote = (results: SyncResult[]) => {
  const total = results.reduce((s, r) => s + r.copiedToSite, 0);
  return total > 0 ? `${rupees(Math.round(total * 100))} already paid through the shop account was added to this material first.` : "";
};

// ─── Once a day (payment-commitment-check cron) ─────────────────────────────

/** Brings every received order with site batches in line, and tells each company's admins what changed */
export async function syncAllOrdersWithSite(): Promise<{ checked: number; changed: number; busy: number; failed: number }> {
  const orders = (await MaterialOrder.find({ status: { $in: BILLED_STATUSES }, "materialBatchIds.0": { $exists: true } })
    .select("_id")
    .lean()) as unknown as { _id: Types.ObjectId }[];
  const changed: SyncResult[] = [];
  let busy = 0;
  let failed = 0;
  for (const o of orders) {
    try {
      const r = await withOrderLocks([String(o._id)], () => syncOrderWithSite(String(o._id), { byName: "Daily check" }));
      if (r && (r.copiedToSite > 0 || r.addedToOrder > 0)) changed.push(r);
    } catch (error) {
      if (error instanceof OrderBusyError) busy++;
      else {
        failed++;
        logger.error("Daily shop order sync failed", { orderId: String(o._id), error: String(error) });
      }
    }
  }

  // The owner sees every change, not only the log
  const byCompany = new Map<string, SyncResult[]>();
  for (const r of changed) byCompany.set(r.clientId, [...(byCompany.get(r.clientId) ?? []), r]);
  for (const [clientId, list] of byCompany) {
    const lines = list.map((r) =>
      r.copiedToSite > 0
        ? `${rupees(Math.round(r.copiedToSite * 100))} paid on order ${r.orderNo} through the shop account is now shown on ${r.projectName}'s ${r.copied.map((c) => c.name).join(", ")}.`
        : `${rupees(r.addedToOrder)} paid on ${r.projectName}'s material is now shown on order ${r.orderNo}.`
    );
    try {
      await PushNotificationService.sendToClientAdmins(clientId, "Shop payments brought in line", lines.join(" "), { category: "material_payment", type: "order_site_sync" });
    } catch (error) {
      logger.error("Telling admins about a shop order sync failed", { clientId, error: String(error) });
    }
  }
  return { checked: orders.length, changed: changed.length, busy, failed };
}
