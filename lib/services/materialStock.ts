/* eslint-disable @typescript-eslint/no-explicit-any -- works on stored MaterialAvailable batches */
// Rules for a project's material batches (MaterialAvailable), shared by every
// route that buys, uses, moves, edits, deletes or pays for stock. See
// payments-plane.md, Step 3A and rules A to J under D3.
//
// Amounts are in rupees here, as they are stored today. Whole paise come with
// the money service (Step 8 on).
import { Types } from "mongoose";

/** Rupee amounts closer than this are equal (amounts are stored as rupees with decimals) */
export const MONEY_SLACK = 0.01;

export type PaymentStatus = "full" | "partial" | "unpaid";

export interface StockBatch {
  _id?: unknown;
  name?: string;
  unit?: string;
  qnt?: number;
  perUnitCost?: number;
  totalCost?: number;
  contractor_name?: string;
  paymentStatus?: PaymentStatus | null;
  amountPaid?: number | null;
  billAmount?: number | null;
  /** The shop order it was received from (lib/services/orderBatches.ts) */
  orderId?: unknown;
  orderPaymentRef?: string | null;
}

/** A batch as it is stored, with whatever other fields it carries */
export interface StoredBatch extends StockBatch {
  _id: Types.ObjectId;
  name: string;
  [field: string]: unknown;
}

/** The parts of a project the stock routes read */
export interface StoredProject {
  _id: Types.ObjectId;
  name: string;
  clientId: Types.ObjectId;
  spent?: number;
  MaterialAvailable?: StoredBatch[];
  MaterialUsed?: StoredBatch[];
  [field: string]: unknown;
}

/** What the vendor billed for this batch: the original bill once some stock moved out */
export const billOf = (m: StockBatch): number =>
  m.billAmount !== undefined && m.billAmount !== null ? Number(m.billAmount) || 0 : Number(m.totalCost) || 0;

/**
 * What is still owed to the vendor. Only a batch with a payment status has a
 * due, as today: a batch saved without payment info is not tracked.
 */
export const dueOf = (m: StockBatch): number => {
  if (m.paymentStatus === undefined || m.paymentStatus === null) return 0;
  const due = billOf(m) - (Number(m.amountPaid) || 0);
  return due > MONEY_SLACK ? due : 0;
};

export const paymentStatusFor = (bill: number, paid: number): PaymentStatus =>
  bill > 0 && paid >= bill - MONEY_SLACK ? "full" : paid > 0 ? "partial" : "unpaid";

/**
 * Step 4, problem 8: the amount paid on a new purchase must match the payment
 * status sent with it. Returns the message to refuse it with, or null.
 * - "full" only with the whole cost
 * - "partial" only below the cost
 * - never below 0 or above the cost (paying ahead is only for advances, P6)
 * A purchase with no payment details is not checked, as old apps send it.
 * `partialCheckedElsewhere`: the "below the cost" check is made on the whole
 * purchase instead (see partialPurchaseError), because the app splits one
 * partial payment over its materials.
 */
export const paymentEntryError = (
  status: unknown,
  amountPaid: unknown,
  cost: number,
  { partialCheckedElsewhere = false }: { partialCheckedElsewhere?: boolean } = {}
): string | null => {
  if (status === undefined && amountPaid === undefined) return null;
  const paid = amountPaid === undefined || amountPaid === null || amountPaid === "" ? 0 : Number(amountPaid);
  if (!Number.isFinite(paid) || paid < 0) return "amountPaid must be 0 or more";
  const costLabel = `₹${(Math.round(cost * 100) / 100).toLocaleString("en-IN")}`;
  if (paid > cost + MONEY_SLACK) return `The amount paid is more than the cost (${costLabel})`;
  if (status === "full" && paid < cost - MONEY_SLACK) {
    return `A full payment must be the whole cost (${costLabel}). Choose "partial" for less.`;
  }
  if (!partialCheckedElsewhere && status === "partial" && cost > 0 && paid >= cost - MONEY_SLACK) {
    return `A partial payment must be less than the cost (${costLabel}). Choose "full" for the whole cost.`;
  }
  return null;
};

/**
 * "Partial" on a purchase of several materials: the app splits the amount
 * typed over the materials by cost, so one small material can get almost its
 * whole cost. The rule is checked on the purchase as a whole: what its partial
 * materials were paid must be below what they cost. Returns the message, or null.
 */
export const partialPurchaseError = (
  items: { paymentStatus?: unknown; amountPaid?: unknown; qnt?: unknown; perUnitCost?: unknown }[]
): string | null => {
  const partial = items.filter((i) => i?.paymentStatus === "partial");
  const cost = partial.reduce((s, i) => s + (Number(i.perUnitCost) || 0) * (Number(i.qnt) || 0), 0);
  const paid = partial.reduce((s, i) => s + (Number(i.amountPaid) || 0), 0);
  if (cost > 0 && paid >= cost - MONEY_SLACK) {
    const costLabel = `₹${(Math.round(cost * 100) / 100).toLocaleString("en-IN")}`;
    return `A partial payment must be less than the cost (${costLabel}). Choose "full" for the whole cost.`;
  }
  return null;
};

export const isUsedUp = (m: StockBatch): boolean => (Number(m.qnt) || 0) <= 0;

/** Rule B: stock moved out of (billAmount > 0) or into (billAmount 0) this batch */
export const hasMovedStock = (m: StockBatch): boolean => m.billAmount !== undefined && m.billAmount !== null;
export const isMovedIn = (m: StockBatch): boolean => hasMovedStock(m) && Number(m.billAmount) === 0;

export const MOVED_OUT_MESSAGE = "Some of this stock was moved to another site";
export const MOVED_IN_MESSAGE = "This stock was moved here from another site";
export const movedMessage = (m: StockBatch) => (isMovedIn(m) ? MOVED_IN_MESSAGE : MOVED_OUT_MESSAGE);

/**
 * Rule F: some of this batch was used or moved away. Usage entries don't say
 * which batch they came from, but usage lowers the quantity and not totalCost,
 * so quantity × rate below totalCost means some was used.
 */
export const wasUsedOrMoved = (m: StockBatch): boolean => {
  if (Number(m.billAmount) > 0) return true;
  const rate = Number(m.perUnitCost) || 0;
  return rate > 0 && (Number(m.qnt) || 0) * rate < (Number(m.totalCost) || 0) - MONEY_SLACK;
};

/** Vendor names compared without capitals or extra spaces; no vendor is "" */
export const vendorKey = (name: unknown): string =>
  typeof name === "string" ? name.trim().replace(/\s+/g, " ").toLowerCase() : "";

/**
 * Rule E: which batches a list shows. Batches at 0 are left out; with
 * includeUsedUp they are shown only while money is still due on them.
 */
export const isShownInList = (m: StockBatch, includeUsedUp = false): boolean =>
  !isUsedUp(m) || (includeUsedUp && dueOf(m) > 0);

export const withoutUsedUp = <T extends StockBatch>(list: T[] | undefined | null, includeUsedUp = false): T[] =>
  (list ?? []).filter((m) => isShownInList(m, includeUsedUp));

/**
 * Rule J: leaves used-up batches out of every MaterialAvailable list inside an
 * answer (a project, a list of projects, a staff member with projects…).
 * Returns a copy; the value read from the cache or database is not changed.
 */
export const stripUsedUpBatches = <T>(value: T, depth = 0): T => {
  if (depth > 6 || value === null || typeof value !== "object") return value;
  if (value instanceof Date || value instanceof Types.ObjectId) return value;
  if (Array.isArray(value)) return value.map((v) => stripUsedUpBatches(v, depth + 1)) as unknown as T;
  const plain = typeof (value as any).toObject === "function" ? (value as any).toObject() : value;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(plain)) {
    out[key] = key === "MaterialAvailable" && Array.isArray(v) ? withoutUsedUp(v as StockBatch[]) : stripUsedUpBatches(v, depth + 1);
  }
  return out as T;
};

/**
 * A MongoDB condition that matches a batch only while the fields that a write
 * depends on still have the values that were read (rule G). A field that was
 * missing must still be missing.
 */
export const unchangedSince = (m: StockBatch, fields: (keyof StockBatch)[]): Record<string, unknown> => {
  const cond: Record<string, unknown> = { _id: m._id };
  for (const f of fields) {
    const v = m[f];
    cond[f] = v === undefined || v === null ? null : v;
  }
  return cond;
};

/** The fields every money or stock write on a batch checks */
export const BATCH_STATE_FIELDS: (keyof StockBatch)[] = ["qnt", "totalCost", "perUnitCost", "amountPaid", "paymentStatus", "billAmount"];

export class ConflictError extends Error {
  constructor(message = "This stock changed while saving. Please try again.") {
    super(message);
    this.name = "ConflictError";
  }
}

/**
 * Runs a read-then-write attempt, again if it returns "conflict" (someone
 * changed the batch in between). After `attempts` tries it throws ConflictError,
 * which routes answer with 409.
 */
export async function retryOnConflict<T>(attempt: () => Promise<T | "conflict">, attempts = 3): Promise<T> {
  for (let i = 0; i < attempts; i++) {
    const result = await attempt();
    if (result !== "conflict") return result;
  }
  throw new ConflictError();
}

/** True for a MongoDB transaction write conflict, which is safe to retry */
export const isWriteConflict = (error: unknown): boolean => {
  const e = error as { code?: number; codeName?: string; errorLabels?: string[]; hasErrorLabel?: (l: string) => boolean };
  return (
    e?.code === 112 ||
    e?.codeName === "WriteConflict" ||
    (typeof e?.hasErrorLabel === "function" && e.hasErrorLabel("TransientTransactionError")) ||
    (Array.isArray(e?.errorLabels) && e.errorLabels.includes("TransientTransactionError"))
  );
};
