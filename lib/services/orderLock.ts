import { randomUUID } from "node:crypto";
import { Types } from "mongoose";
import { MaterialOrder } from "@/lib/models/Xsite/MaterialOrder";
import { logger } from "@/lib/utils/logger";

// One payment or receipt at a time on a shop order (payments-plane.md, Step 3A R3
// point 3). Receiving, a shop payment, a site payment on the order's batches and
// the daily copy all take it, so the money on the order and on its site batches
// can be compared exactly.
//
// - It expires by itself (lockMs), so a server that stops never blocks an order.
// - Only the request holding its token can release it.
// - Several orders are always locked in order of id, so two requests can't wait
//   on each other.
// - It doesn't replace the checks on old values: a request whose lock expired
//   still can't overwrite newer data (every write checks what it read).

export const lockTiming = {
  /** How long a lock lasts if never released */
  lockMs: 2 * 60 * 1000,
  /** How long a request waits for a busy order before answering 409 */
  waitMs: 3000,
  pollMs: 50,
};

export class OrderBusyError extends Error {
  constructor(public orderId: string) {
    super("Someone is recording a payment for this order. Try again in a moment.");
    this.name = "OrderBusyError";
  }
}

export interface OrderLocks {
  token: string;
  orderIds: string[];
  release: () => Promise<void>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function tryLock(orderId: string, token: string): Promise<boolean> {
  const now = new Date();
  const res = await MaterialOrder.updateOne(
    {
      _id: new Types.ObjectId(orderId),
      $and: [
        { $or: [{ paymentLock: null }, { "paymentLock.until": { $lt: now } }] },
        // A receipt saved by the version before this lock existed
        { $or: [{ receiveLock: null }, { receiveLock: { $lt: new Date(now.getTime() - lockTiming.lockMs) } }] },
      ],
    },
    { $set: { paymentLock: { token, until: new Date(now.getTime() + lockTiming.lockMs) } } },
    // Taking a lock is not a change to the order
    { timestamps: false }
  );
  return res.modifiedCount === 1;
}

/** Locks every order, in order of id; throws OrderBusyError (holding nothing) if one stays busy */
export async function acquireOrderLocks(orderIds: string[]): Promise<OrderLocks> {
  const sorted = [...new Set(orderIds.map(String))].sort();
  const token = randomUUID();
  const taken: string[] = [];
  const release = async () => {
    if (taken.length === 0) return;
    await MaterialOrder.updateMany(
      { _id: { $in: taken.map((id) => new Types.ObjectId(id)) }, "paymentLock.token": token },
      { $unset: { paymentLock: 1 } },
      { timestamps: false }
    );
  };
  try {
    for (const id of sorted) {
      const deadline = Date.now() + lockTiming.waitMs;
      while (!(await tryLock(id, token))) {
        if (Date.now() >= deadline) throw new OrderBusyError(id);
        await sleep(lockTiming.pollMs);
      }
      taken.push(id);
    }
  } catch (error) {
    await release().catch((e) => logger.error("Releasing order locks failed", { error: String(e) }));
    throw error;
  }
  return { token, orderIds: sorted, release };
}

/** True while this token still holds the order's lock */
export async function holdsLock(orderId: string, token: string): Promise<boolean> {
  return !!(await MaterialOrder.exists({
    _id: new Types.ObjectId(orderId),
    "paymentLock.token": token,
    "paymentLock.until": { $gt: new Date() },
  }));
}
