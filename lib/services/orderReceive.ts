import { mirrorOrderReceipt } from "@/lib/services/money/mirror";
import { NextRequest } from "next/server";
import type { Document, Model } from "mongoose";
import type { UserSession } from "@/lib/auth/session";
import * as staffModels from "@/lib/models/users/Staff";
import { MaterialOrder, type IMaterialOrder } from "@/lib/models/Xsite/MaterialOrder";
import { Vendor } from "@/lib/models/Xsite/Vendor";
import { notifyOrderEvent } from "@/lib/services/orderNotifications";
import { accountName, isCompanyManager, type OrderResult, type ServiceError } from "@/lib/services/orderService";
import { unitPriceWithGst } from "@/lib/services/orderTotals";
import { asOrderReceipt } from "@/lib/services/orderBatches";
import { OrderBusyError } from "@/lib/services/orderLock";
import { withOrderLocks } from "@/lib/services/orderSiteSync";
import { orderMoney } from "@/lib/services/vendorPayments";
import { recordReceivedOrder } from "@/lib/services/vendorLinks";
import { roundQty } from "@/lib/services/vendorStock";
import { logger } from "@/lib/utils/logger";

// Confirming receipt of a material order (Xsite-Vendor-Plan.md step 19).
//
// The received goods go into the project exactly as if someone had used Add
// Stock: this calls the existing POST /api/material handler with the builder's
// own sign-in, so MaterialAvailable, the MaterialActivity entry, payment
// commitments and reminders, partnership attribution and cache updates all
// behave as they do today. (The plan suggested first moving that 670-line handler
// into a service; it has no tests, so calling it unchanged is the safer way to
// keep its behaviour identical.)
//
// Cost per unit includes GST: it's what the builder pays, so cost reports match
// the shop's bill. The delivery charge is not spread over the materials.

const { Staff } = staffModels as unknown as { Staff: Model<{ permissions?: string[] }> };

type LeanOrder = Omit<IMaterialOrder, keyof Document> & { _id: unknown };
type PaymentStatusIn = "full" | "partial" | "unpaid";

const fail = (status: number, message: string, extra: Partial<ServiceError> = {}): ServiceError => ({ ok: false, status, message, ...extra });

/** Receiving adds project stock, so staff need the same permission as Add Stock */
async function canReceive(session: UserSession): Promise<boolean> {
  if (isCompanyManager(session)) return true;
  if (session.userType !== "staff" || !session.userId) return false;
  const staff = (await Staff.findById(session.userId).select("permissions").lean()) as { permissions?: string[] } | null;
  return !!staff?.permissions?.includes("addMaterial");
}

/** Paise per unit including GST (kept here too for existing imports) */
export { unitPriceWithGst };

/** Splits a rupee amount over values in proportion, in whole paise, adding up exactly */
export function splitAmount(totalRupees: number, values: number[]): number[] {
  const totalPaise = Math.round(totalRupees * 100);
  const sum = values.reduce((a, b) => a + b, 0);
  if (sum <= 0) return values.map(() => 0);
  const parts = values.map((v) => Math.floor((totalPaise * v) / sum));
  parts[parts.length - 1] += totalPaise - parts.reduce((a, b) => a + b, 0);
  return parts.map((p) => p / 100);
}

export interface ReceiveInput {
  items?: unknown;
  materialImages?: unknown;
  billImages?: unknown;
  paymentStatus?: unknown;
  amountPaid?: unknown;
  commitmentDate?: unknown;
  paidBy?: unknown;
  receivedBy?: unknown;
}

export async function receiveOrder(input: {
  session: UserSession;
  order: LeanOrder;
  body: ReceiveInput;
  /** The builder's request: its sign-in is reused for the Add Stock call */
  req: Request;
}): Promise<OrderResult & { failed?: string[] }> {
  const { session, order, body } = input;
  if (!(await canReceive(session))) return fail(403, "You need the Add Materials permission to receive orders");
  if (order.status !== "dispatched" && order.status !== "delivered") {
    return fail(409, order.status === "partially_received" ? "The shop needs to send the rest before you can receive again." : "This order hasn't been dispatched yet.", {
      code: "wrong_status",
    });
  }

  // What arrived
  const sent = new Map<string, number>();
  if (!Array.isArray(body.items)) return fail(400, "Say how much of each item arrived", { field: "items" });
  for (const raw of body.items) {
    const r = (raw ?? {}) as { productId?: unknown; qtyReceived?: unknown };
    const q = Number(r.qtyReceived);
    if (typeof r.productId !== "string" || !Number.isFinite(q) || q < 0) return fail(400, "Each item needs productId and qtyReceived (0 or more)", { field: "items" });
    sent.set(r.productId, roundQty((sent.get(r.productId) ?? 0) + q));
  }
  const lines = order.items.map((item, index) => {
    const remaining = roundQty(item.qty - (item.qtyDelivered ?? 0));
    return { item, index, remaining, received: Math.min(sent.get(String(item.productId)) ?? 0, remaining) };
  });
  for (const l of lines) {
    if ((sent.get(String(l.item.productId)) ?? 0) > l.remaining + 0.0005) {
      return fail(400, `Only ${l.remaining} ${l.item.unit} of ${l.item.name} is still to come`, { field: "items" });
    }
  }
  const receiving = lines.filter((l) => l.received > 0);
  if (receiving.length === 0) return fail(400, "Enter how much arrived. If nothing came, call the shop.", { field: "items" });

  // Payment (optional, as in Add Stock)
  const paymentStatus = body.paymentStatus as PaymentStatusIn | undefined;
  if (paymentStatus !== undefined && !["full", "partial", "unpaid"].includes(paymentStatus)) {
    return fail(400, "paymentStatus must be full, partial or unpaid", { field: "paymentStatus" });
  }
  const values = receiving.map((l) => Math.round(l.received * unitPriceWithGst(l.item.priceAtOrder, l.item.gstRate)));
  const receivedValue = values.reduce((a, b) => a + b, 0);
  let amountPaid = 0;
  if (paymentStatus === "full") amountPaid = receivedValue / 100;
  else if (paymentStatus === "partial") {
    amountPaid = Number(body.amountPaid);
    if (!Number.isFinite(amountPaid) || amountPaid <= 0 || amountPaid * 100 >= receivedValue) {
      return fail(400, "For a part payment, enter an amount less than the total", { field: "amountPaid" });
    }
  }
  let commitmentDate: string | undefined;
  if (paymentStatus === "partial" || paymentStatus === "unpaid") {
    const d = new Date(String(body.commitmentDate ?? ""));
    if (!body.commitmentDate || Number.isNaN(d.getTime())) return fail(400, "Choose when you'll pay the rest", { field: "commitmentDate" });
    commitmentDate = d.toISOString();
  }

  // Claim the order, so a double tap can't add the stock twice and a payment
  // can't be saved at the same moment (the order's payment lock, Step 3A R3)
  try {
    return await withOrderLocks([String(order._id)], (lockToken) => receiveLocked(lockToken));
  } catch (error) {
    if (error instanceof OrderBusyError) return fail(409, "This delivery is already being received. Pull down to refresh.", { code: "busy" });
    throw error;
  }

  async function receiveLocked(lockToken: string): Promise<OrderResult & { failed?: string[] }> {
    // Read again under the lock: another receipt or a payment may have been saved meanwhile
    const fresh = (await MaterialOrder.findById(order._id).lean()) as LeanOrder | null;
    const unchangedItems = (o: LeanOrder) => JSON.stringify(o.items.map((i) => i.qtyDelivered ?? 0));
    if (!fresh || !["dispatched", "delivered"].includes(fresh.status) || unchangedItems(fresh) !== unchangedItems(order)) {
      return fail(409, "This delivery is already being received. Pull down to refresh.", { code: "busy" });
    }
    const vendor = (await Vendor.findById(order.vendorId).select("shopName").lean()) as { shopName?: string } | null;
    const shares = paymentStatus ? splitAmount(amountPaid, values) : [];
    const now = new Date().toISOString();
    const materialItems = receiving.map((l, i) => ({
      projectId: String(order.projectId),
      materialName: l.item.name,
      unit: l.item.unit,
      specs: {
        ...(l.item.specs instanceof Map ? Object.fromEntries(l.item.specs) : (l.item.specs ?? {})),
        ...(l.item.brand ? { brand: l.item.brand } : {}),
        ...(l.item.size ? { size: l.item.size } : {}),
      },
      qnt: l.received,
      perUnitCost: unitPriceWithGst(l.item.priceAtOrder, l.item.gstRate) / 100,
      contractor_name: vendor?.shopName ?? "Xsite shop",
      billingDate: now,
      // Each delivery gets its own batch, so later payments to this shop reach only its material
      mergeIfExists: false,
      ...(paymentStatus ? { paymentStatus, amountPaid: shares[i] } : {}),
      ...(commitmentDate ? { commitmentDate } : {}),
      ...(body.paidBy !== undefined ? { paidBy: body.paidBy } : {}),
      // The same photos and bill cover the whole delivery; Add Stock keeps them per material
      ...(Array.isArray(body.billImages) ? { billImages: body.billImages } : {}),
      ...(Array.isArray(body.materialImages) ? { materialImages: body.materialImages } : {}),
    }));

    // The new batches are marked with this order inside the server (never from the request)
    const added = await asOrderReceipt(order._id, () => callAddStock(input.req, materialItems));
    if (!added.ok) {
      logger.error("Receiving an order: Add Stock failed", { orderId: String(order._id), status: added.status, message: added.message });
      return fail(502, `Couldn't add the material to the project: ${added.message}`);
    }

    // Only lines Add Stock accepted count as received
    const failed: string[] = [];
    const newItems = order.items.map((item) => ({ ...item }));
    let addedValue = 0;
    const batchIds: unknown[] = [];
    receiving.forEach((l, i) => {
      if (added.results[i]?.success) {
        newItems[l.index].qtyDelivered = roundQty((newItems[l.index].qtyDelivered ?? 0) + l.received);
        addedValue += values[i];
        if (added.results[i]?.material?._id) batchIds.push(added.results[i].material!._id);
      } else failed.push(l.item.name);
    });
    if (addedValue === 0) {
      return fail(502, `Couldn't add the material to the project: ${added.results[0]?.error ?? "unknown error"}`);
    }

    const allIn = newItems.every((i) => roundQty(i.qty - (i.qtyDelivered ?? 0)) <= 0);
    const status = allIn ? "received" : "partially_received";
    const firstReceipt = order.items.every((i) => !(i.qtyDelivered ?? 0));
    const paidBefore = fresh.payment?.amountPaid ?? 0;
    // "Paid in full" also covers the shop's delivery charge, which isn't part of any material's cost
    const deliveryPaid = paymentStatus === "full" && firstReceipt ? (order.totals.delivery ?? 0) : 0;
    const paidNow = paymentStatus ? Math.round(amountPaid * 100) + deliveryPaid : 0;
    const amountPaidTotal = Math.min(order.totals.grand, paidBefore + paidNow);
    const payStatus = orderMoney({ status, items: newItems, totals: order.totals, payment: { amountPaid: amountPaidTotal } }).paymentStatus;
    const paymentEntry =
      amountPaidTotal > paidBefore
        ? { amount: amountPaidTotal - paidBefore, atReceipt: true, at: new Date(), byUserId: session.loginUserId, byName: await accountName(session) }
        : null;
    const photos = Array.isArray(body.materialImages)
      ? (body.materialImages as { url?: unknown; publicId?: unknown }[])
          .filter((p) => typeof p?.url === "string" && /^https:\/\//.test(p.url as string))
          .slice(0, 5)
          .map((p) => ({ url: p.url as string, ...(typeof p.publicId === "string" ? { publicId: p.publicId } : {}) }))
      : [];

    const updated = (await MaterialOrder.findOneAndUpdate(
      // Still holding the lock, and nobody changed the payment since it was read
      { _id: order._id, "paymentLock.token": lockToken, "payment.amountPaid": paidBefore === 0 ? { $in: [0, null] } : paidBefore },
      {
        $set: {
          items: newItems,
          status,
          "payment.amountPaid": amountPaidTotal,
          "payment.status": payStatus,
          ...(commitmentDate ? { "payment.commitmentDate": new Date(commitmentDate) } : {}),
          deliveryProof: {
            images: [...(order.deliveryProof?.images ?? []), ...photos].slice(0, 10),
            receivedBy: typeof body.receivedBy === "string" ? body.receivedBy.trim().slice(0, 120) : order.deliveryProof?.receivedBy,
            receivedAt: new Date(),
          },
        },
        $push: {
          materialActivityIds: { $each: added.activityIds },
          materialBatchIds: { $each: batchIds },
          ...(paymentEntry ? { "payment.history": paymentEntry } : {}),
          timeline: {
            status,
            at: new Date(),
            byUserId: session.loginUserId,
            byType: "builder",
            note: allIn ? undefined : `Received part: ${receiving.map((l) => `${l.received} ${l.item.unit} ${l.item.name}`).join(", ")}`,
          },
        },
      },
      { new: true, lean: true }
    )) as LeanOrder | null;
    if (!updated) {
      // The lock was taken over after a long stall: the stock was added, so say so loudly
      logger.error("Order received but the order record couldn't be updated", { orderId: String(order._id) });
      return fail(500, "The material was added to the project, but the order couldn't be updated. Please contact support.");
    }

    // The bill for what arrived (plan step 10): with GST, the first receipt also carries the delivery charge, the last takes the rest
    await mirrorOrderReceipt({
      clientId: String(order.clientId),
      projectId: String(order.projectId),
      orderId: String(order._id),
      vendorId: String(order.vendorId),
      shopName: vendor?.shopName ?? "Xsite shop",
      orderGrand: order.totals.grand,
      deliveryCharge: order.totals.delivery ?? 0,
      firstReceipt,
      lastReceipt: allIn,
      lines: receiving.flatMap((l, i) =>
        added.results[i]?.success && added.results[i]?.material?._id
          ? [
              {
                batchId: String(added.results[i].material!._id),
                name: l.item.name,
                unit: l.item.unit,
                specs: l.item.specs instanceof Map ? Object.fromEntries(l.item.specs) : l.item.specs,
                qty: l.received,
                ratePaise: Math.round(unitPriceWithGst(l.item.priceAtOrder, l.item.gstRate)),
                amountPaise: values[i],
              },
            ]
          : []
      ),
      paidNow,
      photos: Array.isArray(body.billImages)
        ? (body.billImages as { url?: unknown }[]).map((p) => p?.url).filter((u): u is string => typeof u === "string")
        : undefined,
      userId: session.loginUserId,
    });

    await recordReceivedOrder(String(order.vendorId), String(order.clientId), addedValue, { countOrder: firstReceipt }).catch((e) =>
      logger.error("recordReceivedOrder failed", { orderId: String(order._id), error: String(e) })
    );
    notifyOrderEvent(updated, allIn ? "received" : "partially_received");
    logger.info("Order received", { orderId: String(order._id), status, failed: failed.length });
    return {
      ok: true,
      order: updated as never,
      failed,
      message: allIn
        ? "Received. The material is now in the project's stock."
        : "Part received. The shop has been told what's missing.",
    };
  }
}

type AddStockOutcome =
  | { ok: true; results: { success: boolean; error?: string; material?: { _id?: unknown } }[]; activityIds: string[] }
  | { ok: false; status: number; message: string };

/** Runs the existing Add Stock handler (POST /api/material) with the builder's sign-in */
async function callAddStock(original: Request, items: unknown[]): Promise<AddStockOutcome> {
  const { POST } = await import("@/app/api/(Xsite)/material/route");
  const headers: Record<string, string> = { "content-type": "application/json" };
  for (const h of ["authorization", "x-user-details"]) {
    const v = original.headers.get(h);
    if (v) headers[h] = v;
  }
  const res = await POST(new NextRequest(new URL("/api/material", original.url), { method: "POST", headers, body: JSON.stringify(items) }));
  const json = (await res.json().catch(() => ({}))) as {
    success?: boolean;
    results?: { success: boolean; error?: string; material?: { _id?: unknown } }[];
    activityIds?: string[];
    message?: string;
    error?: string;
  };
  if (!res.ok || !json.success) return { ok: false, status: res.status, message: json.message || json.error || "unknown error" };
  return { ok: true, results: json.results ?? [], activityIds: json.activityIds ?? [] };
}
