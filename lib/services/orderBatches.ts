import { AsyncLocalStorage } from "node:async_hooks";
import { Types } from "mongoose";
import { MaterialOrder } from "@/lib/models/Xsite/MaterialOrder";

// Site batches that came from a shop order (payments-plane.md, Step 3A R3).
//
// Such a batch carries `orderId`, set only by the server while the order is
// received (see asOrderReceipt below: it is passed inside the server, never read
// from a request). Batches received before the marker existed are found through
// the order's materialBatchIds, so these rules hold before the one-time script
// (scripts/mark-order-batches.js) has run.
//
// An order batch is never deleted, merged into, added to or re-priced: the shop
// order is the bill, and its payments are compared with these batches.

const receipt = new AsyncLocalStorage<{ orderId: Types.ObjectId }>();

/** Runs fn (the Add Stock call of a receipt) so the batches it creates are marked with the order */
export const asOrderReceipt = <T>(orderId: unknown, fn: () => Promise<T>): Promise<T> =>
  receipt.run({ orderId: new Types.ObjectId(String(orderId)) }, fn);

/** The order being received in this call, if any */
export const receivingOrderId = (): Types.ObjectId | undefined => receipt.getStore()?.orderId;

export interface OrderRef {
  orderId: string;
  orderNo: string;
}

type BatchLike = { _id?: unknown; orderId?: unknown };

/** Which of these batches came from a shop order, by batch id */
export async function ordersOfBatches(batches: BatchLike[]): Promise<Map<string, OrderRef>> {
  const out = new Map<string, OrderRef>();
  const valid = batches.filter((b) => b._id && Types.ObjectId.isValid(String(b._id)));
  if (valid.length === 0) return out;
  const marked = [...new Set(valid.filter((b) => b.orderId).map((b) => String(b.orderId)))];
  const orders = (await MaterialOrder.find({
    $or: [
      { materialBatchIds: { $in: valid.map((b) => new Types.ObjectId(String(b._id))) } },
      ...(marked.length ? [{ _id: { $in: marked.map((id) => new Types.ObjectId(id)) } }] : []),
    ],
  })
    .select("orderNo materialBatchIds")
    .lean()) as unknown as { _id: Types.ObjectId; orderNo: string; materialBatchIds?: Types.ObjectId[] }[];

  for (const b of valid) {
    const id = String(b._id);
    const order = b.orderId
      ? orders.find((o) => String(o._id) === String(b.orderId))
      : orders.find((o) => (o.materialBatchIds ?? []).some((x) => String(x) === id));
    if (order) out.set(id, { orderId: String(order._id), orderNo: order.orderNo });
    // Marked, but its order is gone: still never treated as ordinary stock
    else if (b.orderId) out.set(id, { orderId: String(b.orderId), orderNo: "a shop order" });
  }
  return out;
}

/** The order a single batch came from, or null */
export const orderOfBatch = async (b: BatchLike): Promise<OrderRef | null> =>
  (await ordersOfBatches([b])).get(String(b._id)) ?? null;

export const orderLabel = (ref: OrderRef) => (ref.orderNo === "a shop order" ? ref.orderNo : `shop order ${ref.orderNo}`);
