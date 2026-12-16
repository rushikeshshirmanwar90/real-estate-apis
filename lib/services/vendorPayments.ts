import { NextRequest } from "next/server";
import { Types, type Model } from "mongoose";
import * as clientModels from "@/lib/models/super-admin/Client";
import * as projectModels from "@/lib/models/Project";
import {
  MaterialOrder,
  PAYMENT_METHODS,
  type IMaterialOrder,
  type IPaymentEntry,
  type OrderPaymentStatus,
  type OrderStatus,
  type PaymentMethod,
} from "@/lib/models/Xsite/MaterialOrder";
import { Vendor } from "@/lib/models/Xsite/Vendor";
import { VendorLink } from "@/lib/models/Xsite/VendorLink";
import { connectionOf } from "@/lib/services/vendorConnection";
import { unitPriceWithGst } from "@/lib/services/orderTotals";
import { PushNotificationService } from "@/lib/services/pushNotificationService";
import { logger } from "@/lib/utils/logger";

// What a builder company owes each shop, and recording payments to it.
//
// Payments are only recorded (plan A3): no money moves through Xsite. The order is
// the shop-facing record (the vendor sees what was paid). Each payment also goes to
// the project's material batches through the existing POST /api/material/payment
// handler, so cost reports, payment reminders and partnership shares stay in step.
//
// An order is billed only once the builder confirms receipt:
//   received in full           → the order total (goods + GST + delivery)
//   part received / closed short → what arrived (with GST) + the delivery charge

/** Statuses where the builder owes the shop for what arrived */
export const BILLED_STATUSES: OrderStatus[] = ["partially_received", "received"];

type MoneyOrder = Pick<IMaterialOrder, "status" | "items" | "totals"> & { payment?: { amountPaid?: number } };

export interface OrderMoney {
  /** paise */
  billed: number;
  paid: number;
  due: number;
  paymentStatus: OrderPaymentStatus;
}

export function orderMoney(o: MoneyOrder): OrderMoney {
  const paid = o.payment?.amountPaid ?? 0;
  let billed = 0;
  if (BILLED_STATUSES.includes(o.status)) {
    const items = o.items ?? [];
    const allIn = items.length > 0 && items.every((i) => (i.qtyDelivered ?? 0) >= i.qty - 0.0005);
    if (allIn) billed = o.totals.grand;
    else {
      const goods = items.reduce((sum, i) => sum + Math.round((i.qtyDelivered ?? 0) * unitPriceWithGst(i.priceAtOrder, i.gstRate)), 0);
      billed = goods > 0 ? Math.min(o.totals.grand, goods + (o.totals.delivery ?? 0)) : 0;
    }
  }
  const due = Math.max(0, billed - paid);
  const paymentStatus: OrderPaymentStatus = paid <= 0 ? "unpaid" : billed > 0 && paid >= billed ? "paid" : "partial";
  return { billed, paid, due, paymentStatus };
}

/** Spreads a payment over orders in the given order (oldest first), never more than each one's due */
export function allocatePayment(orders: { id: string; due: number }[], amount: number): { id: string; amount: number }[] {
  const out: { id: string; amount: number }[] = [];
  let left = amount;
  for (const o of orders) {
    if (left <= 0) break;
    const take = Math.min(left, o.due);
    if (take > 0) {
      out.push({ id: o.id, amount: take });
      left -= take;
    }
  }
  return out;
}

export const rupees = (paise = 0) => `₹${(paise / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

const oid = (id: string) => new Types.ObjectId(id);

// The Project model is declared without types; only its name is read here
const { Projects } = projectModels as unknown as { Projects: Model<{ name?: string }> };

const MONEY_FIELDS = "vendorId clientId status items.qty items.qtyDelivered items.priceAtOrder items.gstRate totals payment.amountPaid";

export interface Balance {
  billed: number;
  paid: number;
  due: number;
  /** orders with something still to pay */
  unpaidOrders: number;
}

const emptyBalance = (): Balance => ({ billed: 0, paid: 0, due: 0, unpaidOrders: 0 });

/** Balances grouped by the other side: per shop for a builder, per builder for a shop */
async function balancesBy(filter: Record<string, unknown>, key: "vendorId" | "clientId"): Promise<Map<string, Balance>> {
  const orders = (await MaterialOrder.find({ ...filter, status: { $in: BILLED_STATUSES } })
    .select(MONEY_FIELDS)
    .lean()) as unknown as (MoneyOrder & { vendorId: unknown; clientId: unknown })[];
  const out = new Map<string, Balance>();
  for (const o of orders) {
    const k = String(o[key]);
    const b = out.get(k) ?? emptyBalance();
    const m = orderMoney(o);
    b.billed += m.billed;
    b.paid += Math.min(m.paid, m.billed);
    b.due += m.due;
    if (m.due > 0) b.unpaidOrders += 1;
    out.set(k, b);
  }
  return out;
}

/** What a builder company owes each of its shops */
export const supplierBalances = (clientId: string) => balancesBy({ clientId: oid(clientId) }, "vendorId");

/** What each builder owes this shop (the vendor's Customers tab) */
export const customerBalances = (vendorId: string) => balancesBy({ vendorId: oid(vendorId) }, "clientId");

// ─── One shop's account, for the builder ────────────────────────────────────

type LeanAccountOrder = MoneyOrder & {
  _id: Types.ObjectId;
  orderNo: string;
  projectId: Types.ObjectId;
  createdAt?: Date;
  payment?: { amountPaid?: number; history?: IPaymentEntry[] };
};

export async function supplierAccount(clientId: string, vendorId: string) {
  const [vendor, link, orders, balances] = await Promise.all([
    Vendor.findById(vendorId).select("shopName ownerName phone upiId address categories ratingAvg ratingCount status gstin reportHoldAt").lean(),
    VendorLink.findOne({ vendorId: oid(vendorId), clientId: oid(clientId) }).lean(),
    MaterialOrder.find({ clientId: oid(clientId), vendorId: oid(vendorId), status: { $ne: "requested" } })
      .sort({ createdAt: -1 })
      .limit(200)
      .select("orderNo projectId status items.qty items.qtyDelivered items.priceAtOrder items.gstRate totals payment createdAt")
      .lean(),
    balancesBy({ clientId: oid(clientId), vendorId: oid(vendorId) }, "vendorId"),
  ]);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const v = vendor as any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const l = link as any;
  const list = orders as unknown as LeanAccountOrder[];
  // A live shop the builder found in search has no link yet: its page still opens,
  // so the builder can send a request from it
  const findable = v?.status === "active" && !v?.reportHoldAt;
  if (!v || (!l && list.length === 0 && !findable)) return null;
  if (l?.blockedByVendor && list.length === 0) return null;
  const connection = connectionOf(l);
  // Phone and UPI only once connected (or for a shop already ordered from)
  const showContact = connection === "connected" || list.length > 0;

  const projects = (await Projects.find({ _id: { $in: [...new Set(list.map((o) => String(o.projectId)))] } })
    .select("name")
    .lean()) as unknown as { _id: unknown; name?: string }[];
  const projectName = new Map(projects.map((p) => [String(p._id), p.name ?? null]));

  const payments = list
    .flatMap((o) =>
      (o.payment?.history ?? []).map((h) => ({
        orderId: String(o._id),
        orderNo: o.orderNo,
        amount: h.amount,
        method: h.method ?? null,
        note: h.note ?? null,
        atReceipt: !!h.atReceipt,
        at: h.at,
        byName: h.byName ?? null,
      }))
    )
    .sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime())
    .slice(0, 100);

  return {
    shop: {
      vendorId,
      shopName: v.shopName as string,
      ownerName: (v.ownerName as string) ?? null,
      phone: showContact ? ((v.phone as string) ?? null) : null,
      city: v.address?.city ?? null,
      address: {
        line: v.address?.line ?? "",
        city: v.address?.city ?? "",
        state: v.address?.state ?? "",
        pincode: v.address?.pincode ?? "",
      },
      gstRegistered: !!v.gstin,
      categories: (v.categories as string[]) ?? [],
      ratingAvg: v.ratingAvg ?? 0,
      ratingCount: v.ratingCount ?? 0,
      upiId: showContact ? (v.upiId ?? null) : null,
      available: v.status === "active" && !l?.blockedByVendor,
      isFavourite: !!l?.isFavourite,
      blocked: !!l?.blockedByClient,
      /** none / requested / connected / declined: orders need "connected" */
      connection,
      requestedAt: l?.requestedAt ?? null,
      requestedByName: l?.requestedByName ?? null,
      respondedAt: l?.respondedAt ?? null,
    },
    balance: balances.get(vendorId) ?? emptyBalance(),
    orders: list.map((o) => ({
      _id: String(o._id),
      orderNo: o.orderNo,
      status: o.status,
      projectId: String(o.projectId),
      projectName: projectName.get(String(o.projectId)) ?? null,
      createdAt: o.createdAt ?? null,
      grand: o.totals.grand,
      ...orderMoney(o),
    })),
    payments,
  };
}

// ─── One builder's account, for the shop ────────────────────────────────────

type LeanCustomerOrder = Omit<LeanAccountOrder, "payment"> & {
  payment?: { status?: OrderPaymentStatus; amountPaid?: number; history?: IPaymentEntry[] };
  status: OrderStatus;
  requiredBy?: Date;
  closedReason?: string;
  deliveryAddress?: { city?: string };
  items: { name: string; unit: string; qty: number; qtyDelivered?: number; priceAtOrder: number; gstRate: number }[];
  timeline?: { status: OrderStatus; at: Date }[];
};

/** When the order first reached a status, from its timeline */
const reachedAt = (o: LeanCustomerOrder, ...statuses: OrderStatus[]) =>
  (o.timeline ?? []).find((t) => statuses.includes(t.status))?.at ?? null;

/** Orders that are still moving (not finished, rejected or cancelled) */
const OPEN_FOR_SHOP: OrderStatus[] = ["placed", "accepted", "packed", "dispatched", "delivered", "partially_received"];
const NOT_COUNTED: OrderStatus[] = ["rejected", "cancelled"];

/**
 * Everything the shop knows about one builder (the vendor's customer page):
 * contact and terms, totals, what they owe, every order with its dates (ordered,
 * needed by, accepted, packed, dispatched, delivered, received, or rejected /
 * cancelled and why) and the payments recorded. Null when the builder isn't one
 * of the shop's customers (the same rule as the Customers list) and never ordered.
 */
export async function customerAccount(vendorId: string, clientId: string) {
  const [link, orders, balances, client] = await Promise.all([
    VendorLink.findOne({
      vendorId: oid(vendorId),
      clientId: oid(clientId),
      $or: [{ status: "connected" }, { firstOrderAt: { $exists: true } }, { source: "invite" }, { blockedByVendor: true }],
    }).lean(),
    MaterialOrder.find({ vendorId: oid(vendorId), clientId: oid(clientId), status: { $ne: "requested" } })
      .sort({ createdAt: -1 })
      .limit(200)
      .select(
        "orderNo projectId status items.name items.unit items.qty items.qtyDelivered items.priceAtOrder items.gstRate totals payment requiredBy closedReason deliveryAddress.city timeline.status timeline.at createdAt"
      )
      .lean(),
    balancesBy({ vendorId: oid(vendorId), clientId: oid(clientId) }, "clientId"),
    (Client as unknown as Model<{ name?: string; phoneNumber?: string; city?: string }>)
      .findById(clientId)
      .select("name phoneNumber city")
      .lean(),
  ]);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const l = link as any;
  const list = orders as unknown as LeanCustomerOrder[];
  if (!client || (!l && list.length === 0)) return null;

  const projects = (await Projects.find({ _id: { $in: [...new Set(list.map((o) => String(o.projectId)))] } })
    .select("name")
    .lean()) as unknown as { _id: unknown; name?: string }[];
  const projectName = new Map(projects.map((p) => [String(p._id), p.name ?? null]));

  const counted = list.filter((o) => !NOT_COUNTED.includes(o.status));
  const orderedAt = (o: LeanCustomerOrder) => reachedAt(o, "placed") ?? o.createdAt ?? null;
  const times = counted.map((o) => new Date(orderedAt(o) ?? 0).getTime()).filter((t) => t > 0);

  const payments = list
    .flatMap((o) =>
      (o.payment?.history ?? []).map((h) => ({
        orderId: String(o._id),
        orderNo: o.orderNo,
        amount: h.amount,
        method: h.method ?? null,
        note: h.note ?? null,
        at: h.at,
        byName: h.byName ?? null,
      }))
    )
    .sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime())
    .slice(0, 100);

  return {
    customer: {
      linkId: l ? String(l._id) : null,
      clientId,
      name: client.name ?? "Builder",
      phone: client.phoneNumber ?? null,
      city: client.city ?? null,
      blocked: !!l?.blockedByVendor,
      invitedYou: l?.source === "invite",
      connectedAt: l?.respondedAt ?? l?.firstOrderAt ?? null,
      requestNote: l?.requestNote ?? null,
      creditLimit: l?.creditLimit ?? 0,
      creditDays: l?.creditDays ?? 0,
    },
    stats: {
      orderCount: counted.length,
      totalValue: counted.reduce((sum, o) => sum + (o.totals?.grand ?? 0), 0),
      openOrders: list.filter((o) => OPEN_FOR_SHOP.includes(o.status)).length,
      completedOrders: list.filter((o) => o.status === "received").length,
      firstOrderAt: times.length ? new Date(Math.min(...times)) : null,
      lastOrderAt: times.length ? new Date(Math.max(...times)) : null,
    },
    balance: balances.get(clientId) ?? emptyBalance(),
    orders: list.map((o) => ({
      _id: String(o._id),
      orderNo: o.orderNo,
      status: o.status,
      projectName: projectName.get(String(o.projectId)) ?? null,
      deliveryCity: o.deliveryAddress?.city ?? null,
      items: (o.items ?? []).map((i) => ({ name: i.name, unit: i.unit, qty: i.qty, qtyDelivered: i.qtyDelivered ?? 0 })),
      grand: o.totals?.grand ?? 0,
      ...orderMoney(o),
      paymentStatus: o.payment?.status ?? "unpaid",
      closedReason: o.closedReason ?? null,
      dates: {
        orderedAt: orderedAt(o),
        requiredBy: o.requiredBy ?? null,
        acceptedAt: reachedAt(o, "accepted"),
        packedAt: reachedAt(o, "packed"),
        dispatchedAt: reachedAt(o, "dispatched"),
        deliveredAt: reachedAt(o, "delivered"),
        receivedAt: reachedAt(o, "received", "partially_received"),
        closedAt: reachedAt(o, "rejected", "cancelled"),
      },
    })),
    payments,
  };
}

// ─── Recording a payment ────────────────────────────────────────────────────

const { Client } = clientModels as unknown as { Client: Model<{ name?: string }> };

export type PaymentFailure = { ok: false; status: number; message: string; field?: string };

export interface RecordPaymentInput {
  clientId: string;
  vendorId: string;
  /** rupees, as typed */
  amount: unknown;
  method: unknown;
  note?: unknown;
  /** pay one order; otherwise the oldest unpaid orders first */
  orderId?: unknown;
  byUserId?: string;
  byName: string;
  /** The builder's request: its sign-in is reused for the project material update */
  req: Request;
}

export async function recordSupplierPayment(input: RecordPaymentInput): Promise<
  | PaymentFailure
  | { ok: true; total: number; applied: { orderId: string; orderNo: string; amount: number }[]; warnings: string[] }
> {
  const fail = (status: number, message: string, field?: string): PaymentFailure => ({ ok: false, status, message, field });

  const rupeeAmount = Number(input.amount);
  if (!Number.isFinite(rupeeAmount) || rupeeAmount <= 0) return fail(400, "Enter the amount you paid", "amount");
  const amount = Math.round(rupeeAmount * 100);
  if (amount < 1) return fail(400, "Enter the amount you paid", "amount");
  if (!PAYMENT_METHODS.includes(input.method as PaymentMethod)) return fail(400, "Choose how you paid", "method");
  const method = input.method as PaymentMethod;
  const note = typeof input.note === "string" ? input.note.trim().slice(0, 300) : "";
  if (input.orderId !== undefined && (typeof input.orderId !== "string" || !Types.ObjectId.isValid(input.orderId))) {
    return fail(400, "Unknown order", "orderId");
  }

  const filter: Record<string, unknown> = {
    clientId: oid(input.clientId),
    vendorId: oid(input.vendorId),
    status: { $in: BILLED_STATUSES },
    ...(input.orderId ? { _id: oid(input.orderId as string) } : {}),
  };
  const orders = (await MaterialOrder.find(filter)
    .sort({ createdAt: 1 })
    .select("orderNo projectId status items totals payment.amountPaid materialBatchIds")
    .lean()) as unknown as (LeanAccountOrder & { materialBatchIds?: Types.ObjectId[] })[];

  const owing = orders.map((o) => ({ o, ...orderMoney(o) })).filter((x) => x.due > 0);
  const totalDue = owing.reduce((s, x) => s + x.due, 0);
  if (totalDue <= 0) return fail(400, input.orderId ? "This order is already paid" : "Nothing is owed to this shop");
  if (amount > totalDue) {
    return fail(400, `You owe ${rupees(totalDue)}${input.orderId ? " on this order" : " to this shop"}. Enter that or less.`, "amount");
  }

  const plan = allocatePayment(
    owing.map((x) => ({ id: String(x.o._id), due: x.due })),
    amount
  );
  const applied: { orderId: string; orderNo: string; amount: number }[] = [];
  const warnings: string[] = [];

  for (const p of plan) {
    const x = owing.find((w) => String(w.o._id) === p.id)!;
    const newPaid = x.paid + p.amount;
    const status = orderMoney({ ...x.o, payment: { amountPaid: newPaid } }).paymentStatus;
    const entry: IPaymentEntry = {
      amount: p.amount,
      method,
      ...(note ? { note } : {}),
      at: new Date(),
      ...(input.byUserId && Types.ObjectId.isValid(input.byUserId) ? { byUserId: oid(input.byUserId) } : {}),
      byName: input.byName,
    };
    // Only if nobody changed this order's payment since it was read
    const updated = await MaterialOrder.findOneAndUpdate(
      { _id: x.o._id, "payment.amountPaid": x.paid === 0 ? { $in: [0, null] } : x.paid },
      { $set: { "payment.amountPaid": newPaid, "payment.status": status }, $push: { "payment.history": entry } },
      { new: true, lean: true }
    );
    if (!updated) {
      if (applied.length === 0) return fail(409, "Someone just recorded a payment for this shop. Pull down to refresh and try again.");
      warnings.push(`Stopped before ${x.o.orderNo}: it changed while saving. Check the balance and record the rest.`);
      break;
    }
    applied.push({ orderId: p.id, orderNo: x.o.orderNo, amount: p.amount });

    const batchIds = (x.o.materialBatchIds ?? []).map(String);
    if (batchIds.length) {
      const sync = await callMaterialPayment(input.req, {
        projectId: String(x.o.projectId),
        clientId: input.clientId,
        materialIds: batchIds,
        amountPaid: p.amount / 100,
      });
      // 404 / 400: the batches were received without a payment status, or are already paid there
      if (!sync.ok && sync.status >= 500) {
        warnings.push(`${x.o.orderNo}: saved, but the project's material cost couldn't be updated (${sync.message}).`);
      }
      if (!sync.ok) logger.warn("Supplier payment: project material not updated", { orderId: p.id, status: sync.status, message: sync.message });
    }
  }

  const total = applied.reduce((s, a) => s + a.amount, 0);
  logger.info("Supplier payment recorded", { clientId: input.clientId, vendorId: input.vendorId, total, orders: applied.length });
  void notifyVendorOfPayment(input.clientId, input.vendorId, total, applied).catch((error) =>
    logger.error("Payment notification failed", { vendorId: input.vendorId, error: String(error) })
  );
  return { ok: true, total, applied, warnings };
}

// ─── Payments made on the site's material page ─────────────────────────────
//
// The project's details page records payments on material batches directly
// (POST /api/material/payment). A batch that came from a shop order has to carry
// that payment to the order too, or the shop never sees it (Customers tab,
// balances). This works by difference, so it can run any number of times:
//
//   missing = (paid on the order's batches) − (paid on the order), up to what's due
//
// A payment recorded through the shop account (recordSupplierPayment) has already
// updated both sides, so it adds nothing; one made on the details page adds just
// its share; and payments made there before this existed are picked up too.

type SiteSyncOrder = LeanAccountOrder & {
  clientId: Types.ObjectId;
  vendorId: Types.ObjectId;
  materialBatchIds?: Types.ObjectId[];
};

/** For pages that show balances: carries missing site payments over first, never failing the page */
export async function catchUpSitePayments(scope: { clientId?: string; vendorId?: string }): Promise<void> {
  try {
    await syncOrderPaymentsFromSite(scope);
  } catch (error) {
    logger.warn("Site payment catch-up failed", { ...scope, error: error instanceof Error ? error.message : String(error) });
  }
}

/** Less than a rupee apart is rounding between rupees on the site and paise here */
const SITE_SYNC_SLACK = 100;

export async function syncOrderPaymentsFromSite(
  scope: { clientId?: string; vendorId?: string; projectId?: string; batchIds?: string[] },
  by: { byUserId?: string; byName?: string; notify?: boolean } = {}
): Promise<{ orderId: string; orderNo: string; clientId: string; vendorId: string; amount: number }[]> {
  if (!scope.clientId && !scope.vendorId) return [];
  const filter: Record<string, unknown> = {
    status: { $in: BILLED_STATUSES },
    ...(scope.clientId ? { clientId: oid(scope.clientId) } : {}),
    ...(scope.vendorId ? { vendorId: oid(scope.vendorId) } : {}),
    ...(scope.projectId ? { projectId: oid(scope.projectId) } : {}),
  };
  const wanted = scope.batchIds ? new Set(scope.batchIds.map(String)) : null;
  const orders = ((await MaterialOrder.find(filter)
    .select("orderNo clientId vendorId projectId status items totals payment.amountPaid materialBatchIds")
    .limit(500)
    .lean()) as unknown as SiteSyncOrder[]).filter((o) => {
    const ids = (o.materialBatchIds ?? []).map(String);
    return ids.length > 0 && (!wanted || ids.some((id) => wanted.has(id)));
  });
  if (orders.length === 0) return [];

  // What each batch shows as paid, from the projects these orders went to
  const projects = (await Projects.find({ _id: { $in: [...new Set(orders.map((o) => String(o.projectId)))].map(oid) } })
    .select("MaterialAvailable._id MaterialAvailable.amountPaid")
    .lean()) as unknown as { MaterialAvailable?: { _id: unknown; amountPaid?: number }[] }[];
  const batchPaid = new Map<string, number>();
  for (const p of projects) for (const m of p.MaterialAvailable ?? []) batchPaid.set(String(m._id), Number(m.amountPaid) || 0);

  const applied: { orderId: string; orderNo: string; clientId: string; vendorId: string; amount: number }[] = [];
  for (const o of orders) {
    const ids = (o.materialBatchIds ?? []).map(String).filter((id) => batchPaid.has(id));
    if (ids.length === 0) continue; // batches gone from the project: nothing to go by
    const sitePaid = Math.round(ids.reduce((sum, id) => sum + (batchPaid.get(id) ?? 0), 0) * 100);
    const money = orderMoney(o);
    const missing = Math.min(sitePaid - money.paid, money.due);
    if (missing < SITE_SYNC_SLACK) continue;

    const newPaid = money.paid + missing;
    const entry: IPaymentEntry = {
      amount: missing,
      note: "Paid on the site's material page",
      at: new Date(),
      ...(by.byUserId && Types.ObjectId.isValid(by.byUserId) ? { byUserId: oid(by.byUserId) } : {}),
      byName: by.byName ?? "Site payment",
    };
    // Only if nobody changed this order's payment since it was read
    const updated = await MaterialOrder.findOneAndUpdate(
      { _id: o._id, "payment.amountPaid": money.paid === 0 ? { $in: [0, null] } : money.paid },
      {
        $set: { "payment.amountPaid": newPaid, "payment.status": orderMoney({ ...o, payment: { amountPaid: newPaid } }).paymentStatus },
        $push: { "payment.history": entry },
      },
      { new: true, lean: true }
    );
    if (!updated) continue; // changed meanwhile; the next sync catches up
    applied.push({ orderId: String(o._id), orderNo: o.orderNo, clientId: String(o.clientId), vendorId: String(o.vendorId), amount: missing });
  }

  if (applied.length) {
    logger.info("Site payments carried to shop orders", { ...scope, batchIds: undefined, orders: applied.length });
    if (by.notify) {
      // One message per builder and shop
      const pairs = new Map<string, typeof applied>();
      for (const a of applied) pairs.set(`${a.clientId}:${a.vendorId}`, [...(pairs.get(`${a.clientId}:${a.vendorId}`) ?? []), a]);
      for (const list of pairs.values()) {
        const total = list.reduce((sum, a) => sum + a.amount, 0);
        void notifyVendorOfPayment(list[0].clientId, list[0].vendorId, total, list).catch((error) =>
          logger.error("Payment notification failed", { vendorId: list[0].vendorId, error: String(error) })
        );
      }
    }
  }
  return applied;
}

async function notifyVendorOfPayment(clientId: string, vendorId: string, total: number, applied: { orderNo: string }[]) {
  const client = (await Client.findById(clientId).select("name").lean()) as { name?: string } | null;
  const forWhat = applied.length === 1 ? ` for ${applied[0].orderNo}` : ` for ${applied.length} orders`;
  await PushNotificationService.sendToUsers(
    [vendorId],
    "Payment recorded",
    `${client?.name ?? "A builder"} recorded ${rupees(total)} paid to you${forWhat}.`,
    { category: "vendor_customer", clientId }
  );
}

/** Runs the existing material payment handler (POST /api/material/payment) with the builder's sign-in */
async function callMaterialPayment(
  original: Request,
  body: { projectId: string; clientId: string; materialIds: string[]; amountPaid: number }
): Promise<{ ok: true } | { ok: false; status: number; message: string }> {
  try {
    const { POST } = await import("@/app/api/(Xsite)/material/payment/route");
    const headers: Record<string, string> = { "content-type": "application/json" };
    for (const h of ["authorization", "x-user-details"]) {
      const v = original.headers.get(h);
      if (v) headers[h] = v;
    }
    const res = await POST(new NextRequest(new URL("/api/material/payment", original.url), { method: "POST", headers, body: JSON.stringify(body) }));
    if (res.ok) return { ok: true };
    const json = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
    return { ok: false, status: res.status, message: json.error || json.message || "unknown error" };
  } catch (error) {
    return { ok: false, status: 500, message: error instanceof Error ? error.message : String(error) };
  }
}
