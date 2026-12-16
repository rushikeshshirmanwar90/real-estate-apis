/* eslint-disable @typescript-eslint/no-explicit-any -- test helpers over stored documents */
// Shop orders for tests that receive and pay them through the real services and
// routes (see materialHarness.ts for the project side). Amounts on orders are
// paise; prices are before GST, as the shop sets them.
import mongoose, { Types } from "mongoose";
import { NextRequest } from "next/server";
import { MaterialOrder } from "@/lib/models/Xsite/MaterialOrder";
import { receiveOrder } from "@/lib/services/orderReceive";
import { computeOrderTotals } from "@/lib/services/orderTotals";
import { COMPANY, OWNER_LOGIN, SITE_A, ownerSession, readProject } from "./materialHarness";

export const VENDOR = "64b000000000000000000f51";
export const ORDER_1 = "64b000000000000000000f61";
export const ORDER_2 = "64b000000000000000000f62";
export const PRODUCT = { Cement: "64b000000000000000000f71", Sand: "64b000000000000000000f72", Steel: "64b000000000000000000f73" };

export type OrderLine = { name: keyof typeof PRODUCT; unit: string; qty: number; price: number; gstRate?: number };

export const builderRequest = () =>
  new NextRequest("http://localhost/api/orders/receive", { method: "POST", headers: { authorization: "Bearer test" } });

export async function seedVendor() {
  await mongoose.connection.collection("vendors").insertOne({ _id: new Types.ObjectId(VENDOR), shopName: "Shree Traders" });
}

/** A dispatched order, written straight into the collection */
let seeded = 0;
export async function seedOrder(opts: { id: string; orderNo: string; lines: OrderLine[]; delivery?: number; projectId?: string }) {
  const priced = computeOrderTotals(
    opts.lines.map((l) => ({ qty: l.qty, price: { amount: l.price, gstRate: l.gstRate ?? 0, inclGst: false } })),
    opts.delivery ?? 0
  );
  await mongoose.connection.collection("materialorders").insertOne({
    _id: new Types.ObjectId(opts.id),
    orderNo: opts.orderNo,
    clientId: new Types.ObjectId(COMPANY),
    projectId: new Types.ObjectId(opts.projectId ?? SITE_A),
    vendorId: new Types.ObjectId(VENDOR),
    items: opts.lines.map((l, i) => ({
      productId: new Types.ObjectId(PRODUCT[l.name]),
      name: l.name,
      unit: l.unit,
      specs: {},
      qty: l.qty,
      priceAtOrder: priced.lines[i].priceAtOrder,
      gstRate: l.gstRate ?? 0,
      qtyDelivered: 0,
    })),
    status: "dispatched",
    fulfilment: "delivery",
    deliveryAddress: { line: "Plot 4", city: "Pune", state: "MH" },
    totals: priced.totals,
    payment: { status: "unpaid", amountPaid: 0, history: [] },
    timeline: [],
    materialActivityIds: [],
    placedBy: new Types.ObjectId(OWNER_LOGIN),
    // Orders seeded first are older ("oldest first" payments)
    createdAt: new Date(Date.UTC(2026, 11, 1) + 1000 * ++seeded),
  });
}

/** Receives everything still to come (or only the named materials), the way the app does */
export async function receiveAll(
  orderId: string,
  payment: { paymentStatus?: "full" | "partial" | "unpaid"; amountPaid?: number } = { paymentStatus: "unpaid" },
  only?: string[]
) {
  const order = (await MaterialOrder.findById(orderId).lean()) as any;
  return receiveOrder({
    session: ownerSession as any,
    order,
    body: {
      items: order.items.map((i: any) => ({
        productId: String(i.productId),
        qtyReceived: only && !only.includes(i.name) ? 0 : i.qty - (i.qtyDelivered ?? 0),
      })),
      ...payment,
      ...(payment.paymentStatus && payment.paymentStatus !== "full" ? { commitmentDate: "2026-12-30" } : {}),
    },
    req: builderRequest(),
  });
}

export const readOrder = (id: string): Promise<any> =>
  mongoose.connection.collection("materialorders").findOne({ _id: new Types.ObjectId(id) });

/** The order's batches on its site, by material name */
export async function orderBatches(orderId: string): Promise<Record<string, any>> {
  const order = await readOrder(orderId);
  const ids = new Set((order.materialBatchIds ?? []).map(String));
  const project = await readProject(String(order.projectId ?? SITE_A));
  const out: Record<string, any> = {};
  for (const m of project.MaterialAvailable ?? []) if (ids.has(String(m._id))) out[m.name] = m;
  return out;
}

/** Rupees paid to the vendor as each side records it: the order (goods and delivery) and its batches */
export async function paidBothSides(orderId: string) {
  const order = await readOrder(orderId);
  const batches = Object.values(await orderBatches(orderId));
  return {
    order: (order.payment?.amountPaid ?? 0) / 100,
    site: Math.round(batches.reduce((s, b: any) => s + (Number(b.amountPaid) || 0), 0) * 100) / 100,
  };
}
