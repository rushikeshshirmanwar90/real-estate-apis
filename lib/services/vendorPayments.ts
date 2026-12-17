import { mirrorPayment } from "@/lib/services/money/mirror";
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
import { OrderBusyError } from "@/lib/services/orderLock";
import { syncOrderWithSite, unmatchedWarning, withOrderLocks } from "@/lib/services/orderSiteSync";
import { logger } from "@/lib/utils/logger";
import { resolveCommitments } from "@/lib/services/paymentCommitmentService";

// What a builder company owes each shop, and recording payments to it.
//
// Payments are only recorded (plan A3): no money moves through Xsite. The order is
// the shop-facing record (the vendor sees what was paid). Each payment is then
// copied to the order's site batches (orderSiteSync.ts), so cost reports and
// payment reminders stay in step. A shop payment doesn't say who paid, so it adds
// no partnership ledger line (payments-plane.md, Step 15).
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
  /** The builder's request (no longer needed: the site material is updated directly) */
  req?: Request;
  /** The app's requestId, so the copy in the new money records is saved once too */
  requestId?: string;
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
  const readOwing = async (onlyIds?: string[]) => {
    const orders = (await MaterialOrder.find(onlyIds ? { ...filter, _id: { $in: onlyIds.map(oid) } } : filter)
      .sort({ createdAt: 1 })
      .select("orderNo projectId status items totals payment.amountPaid")
      .lean()) as unknown as LeanAccountOrder[];
    const owing = orders.map((o) => ({ o, ...orderMoney(o) })).filter((x) => x.due > 0);
    return { owing, totalDue: owing.reduce((s, x) => s + x.due, 0) };
  };
  const checkAmount = (totalDue: number): PaymentFailure | null => {
    if (totalDue <= 0) return fail(400, input.orderId ? "This order is already paid" : "Nothing is owed to this shop");
    if (amount > totalDue) {
      return fail(400, `You owe ${rupees(totalDue)}${input.orderId ? " on this order" : " to this shop"}. Enter that or less.`, "amount");
    }
    return null;
  };

  const first = await readOwing();
  const refused = checkAmount(first.totalDue);
  if (refused) return refused;

  // One payment at a time on each order (Step 3A R3): its orders are locked, in
  // order of id, and read again under the lock
  try {
    return await withOrderLocks(
      first.owing.map((x) => String(x.o._id)),
      async () => {
        const { owing, totalDue } = await readOwing(first.owing.map((x) => String(x.o._id)));
        const refusedNow = checkAmount(totalDue);
        if (refusedNow) return refusedNow;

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

          // The same payment as a PayeePayment on the order's bills (plan step 10)
          await mirrorPayment({
            clientId: input.clientId,
            orderId: p.id,
            amountPaise: p.amount,
            method,
            note,
            userId: input.byUserId,
            requestId: input.requestId,
          });

          // A fully paid order closes the promises on its batches (Step 5), even
          // when the copy below can't reach a batch that is gone from the site
          if (status === "paid") {
            try {
              await resolveCommitments("material", ((updated as { materialBatchIds?: unknown[] }).materialBatchIds ?? []).map(String), "paid_full");
            } catch (promiseError) {
              logger.error("Closing the promises of a paid order failed", { orderId: p.id, error: String(promiseError) });
            }
          }

          // The copy to the order's site batches (R3 point 7). It retries its own
          // writes; anything still wrong is told to the user, not only logged.
          try {
            const synced = await syncOrderWithSite(p.id, { byName: input.byName });
            if (synced && !synced.matched) warnings.push(unmatchedWarning(synced));
          } catch (copyError) {
            logger.error("Shop payment saved, but its site material couldn't be updated", { orderId: p.id, error: String(copyError) });
            warnings.push(
              `${rupees(p.amount)} was saved on order ${x.o.orderNo}, but ${await projectName(x.o.projectId)}'s material still shows it as due. Don't pay it again on the site: it will be corrected on the next payment there, or overnight.`
            );
          }
        }

        const total = applied.reduce((s, a) => s + a.amount, 0);
        logger.info("Supplier payment recorded", { clientId: input.clientId, vendorId: input.vendorId, total, orders: applied.length });
        void notifyVendorOfPayment(input.clientId, input.vendorId, total, applied).catch((error) =>
          logger.error("Payment notification failed", { vendorId: input.vendorId, error: String(error) })
        );
        return { ok: true as const, total, applied, warnings };
      }
    );
  } catch (error) {
    if (error instanceof OrderBusyError) return fail(409, error.message);
    throw error;
  }
}

const projectName = async (projectId: unknown): Promise<string> => {
  const project = (await Projects.findById(projectId).select("name").lean()) as { name?: string } | null;
  return project?.name || "the site";
};

// Payments made on the site's material page reach the order through the site
// payment route, and older differences through the daily check: see
// orderSiteSync.ts.

/** Tells the shop a payment was recorded */
export async function notifyVendorOfPayment(clientId: string, vendorId: string, total: number, applied: { orderNo: string }[]) {
  const client = (await Client.findById(clientId).select("name").lean()) as { name?: string } | null;
  const forWhat = applied.length === 1 ? ` for ${applied[0].orderNo}` : ` for ${applied.length} orders`;
  await PushNotificationService.sendToUsers(
    [vendorId],
    "Payment recorded",
    `${client?.name ?? "A builder"} recorded ${rupees(total)} paid to you${forWhat}.`,
    { category: "vendor_customer", clientId }
  );
}
