import type { ClientSession, Document } from "mongoose";
import { computeStatus, VendorProduct, type IVendorProduct } from "@/lib/models/Xsite/VendorProduct";
import { StockMovement, type StockMovementType } from "@/lib/models/Xsite/StockMovement";
import { logger } from "@/lib/utils/logger";
import { withOptionalTransaction } from "@/lib/utils/transaction-helper";

// The only place that changes a vendor product's stock numbers (plan steps 8 and 10;
// steps 17-20 add reserve, release, dispatch and return here too).
//
// Each change is ONE conditional findOneAndUpdate with an update pipeline: the
// check ("would this leave less on hand than is reserved?"), the new quantity and
// the new status are all worked out by MongoDB on the same document in the same
// write. So two changes at the same moment can't leave wrong numbers, with or
// without a replica set. The StockMovement row is written in the same transaction
// when transactions are available; without them, a failed history write undoes
// the quantity change by hand.

export { computeStatus };

/** Quantities are kept to 3 decimals (kg, cubic meter, ...) so float sums stay tidy. */
export const roundQty = (n: number): number => Math.round(n * 1000) / 1000;

const FREE_QTY = { $subtract: ["$qtyOnHand", "$qtyReserved"] };

/** computeStatus written as an aggregation expression, for update pipelines. */
export const STATUS_EXPR = {
  $switch: {
    branches: [
      { case: { $lte: [FREE_QTY, 0] }, then: "out" },
      { case: { $lte: [FREE_QTY, "$reorderLevel"] }, then: "low" },
    ],
    default: "available",
  },
};

/** Pipeline stage that recomputes status. Put it after every stage that changes a quantity. */
export const RECOMPUTE_STATUS = { $set: { status: STATUS_EXPR } };

const addToOnHand = (delta: number) => ({ $round: [{ $add: ["$qtyOnHand", delta] }, 3] });

export type LeanProduct = Omit<IVendorProduct, keyof Document | "vendorId"> & {
  _id: unknown;
  vendorId: unknown;
};

export type StockChangeResult =
  | { ok: true; product: LeanProduct; movementId: string }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "below_reserved"; qtyOnHand: number; qtyReserved: number };

/**
 * Goods coming in (inward, qty > 0) or a correction (adjust, qty may be negative).
 * Refused when the product isn't this vendor's, is deleted, or the change would
 * leave less on hand than is reserved for open orders.
 */
export async function changeOnHand(input: {
  vendorId: string;
  productId: string;
  type: Extract<StockMovementType, "inward" | "adjust">;
  qty: number;
  note?: string;
  /** inward: what the shop paid per unit for this lot (paise) */
  unitCost?: number;
  byUserId?: string;
}): Promise<StockChangeResult> {
  const delta = roundQty(input.qty);
  if (!Number.isFinite(delta) || delta === 0) throw new Error("qty must be a non-zero number");
  if (input.type === "inward" && delta < 0) throw new Error("inward qty must be more than 0");

  const owned = { _id: input.productId, vendorId: input.vendorId, isActive: true };

  return withOptionalTransaction(async (session?: ClientSession) => {
    const product = (await VendorProduct.findOneAndUpdate(
      { ...owned, $expr: { $gte: [addToOnHand(delta), "$qtyReserved"] } },
      [{ $set: { qtyOnHand: addToOnHand(delta) } }, RECOMPUTE_STATUS],
      { new: true, lean: true, session }
    )) as LeanProduct | null;

    if (!product) {
      // Work out why, so the app can say something useful
      const current = (await VendorProduct.findOne(owned)
        .select("qtyOnHand qtyReserved")
        .lean()
        .session(session ?? null)) as { qtyOnHand: number; qtyReserved: number } | null;
      if (!current) return { ok: false as const, reason: "not_found" as const };
      return {
        ok: false as const,
        reason: "below_reserved" as const,
        qtyOnHand: current.qtyOnHand,
        qtyReserved: current.qtyReserved,
      };
    }

    try {
      const [movement] = await StockMovement.create(
        [
          {
            vendorId: input.vendorId,
            productId: input.productId,
            type: input.type,
            qty: delta,
            balanceAfter: product.qtyOnHand,
            reservedAfter: product.qtyReserved,
            note: input.note || undefined,
            ...(input.unitCost !== undefined ? { unitCost: input.unitCost } : {}),
            byUserId: input.byUserId,
          },
        ],
        { session }
      );
      return { ok: true as const, product, movementId: String(movement._id) };
    } catch (error) {
      if (!session) {
        // No transaction to roll back: undo the quantity change so stock and history agree
        await VendorProduct.updateOne({ _id: input.productId }, [
          { $set: { qtyOnHand: addToOnHand(-delta) } },
          RECOMPUTE_STATUS,
        ]).catch((undoError: unknown) =>
          logger.error("Stock change could not be undone after history write failed", {
            productId: input.productId,
            delta,
            error: undoError instanceof Error ? undoError.message : String(undoError),
          })
        );
      }
      throw error;
    }
  });
}

/**
 * Creates a product. Any opening stock is recorded as an "inward" movement in the
 * same transaction, so the history always adds up to qtyOnHand.
 */
/** The purchase price (paise) in product details, if one was given */
const costOf = (details: Record<string, unknown>): number | undefined => {
  const cost = (details.purchasePrice as { amount?: unknown } | null | undefined)?.amount;
  return typeof cost === "number" ? cost : undefined;
};

export async function createProductWithStock(input: {
  vendorId: string;
  details: Record<string, unknown>;
  openingQty: number;
  byUserId?: string;
}): Promise<LeanProduct> {
  const openingQty = roundQty(input.openingQty);

  return withOptionalTransaction(async (session?: ClientSession) => {
    const [created] = await VendorProduct.create(
      [
        {
          ...input.details,
          vendorId: input.vendorId,
          qtyOnHand: openingQty,
          qtyReserved: 0,
          // Also set by the model's validate hook; set here so no write path can skip it
          status: computeStatus({ qtyOnHand: openingQty, qtyReserved: 0, reorderLevel: Number(input.details.reorderLevel) || 0 }),
        },
      ],
      { session }
    );

    if (openingQty > 0) {
      try {
        await StockMovement.create(
          [
            {
              vendorId: input.vendorId,
              productId: created._id,
              type: "inward",
              qty: openingQty,
              balanceAfter: openingQty,
              reservedAfter: 0,
              note: "Opening stock",
              ...(costOf(input.details) !== undefined ? { unitCost: costOf(input.details) } : {}),
              byUserId: input.byUserId,
            },
          ],
          { session }
        );
      } catch (error) {
        if (!session) await VendorProduct.deleteOne({ _id: created._id }).catch(() => undefined);
        throw error;
      }
    }

    return created.toObject() as unknown as LeanProduct;
  });
}

/**
 * Update pipeline for product details. `changes` holds top-level fields; null
 * removes a field; `price` is merged into the saved price. Status is recomputed in
 * the same write, since the reorder level may have changed. Quantities are ignored.
 */
export function detailsUpdatePipeline(changes: Record<string, unknown>) {
  const set: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(changes)) {
    if (key === "qtyOnHand" || key === "qtyReserved" || key === "status" || key === "vendorId") continue;
    if (value === null) set[key] = "$$REMOVE";
    else if (key === "price") set.price = { $mergeObjects: ["$price", { $literal: value }] };
    // $literal so a string can never be read as a field path or operator
    else set[key] = { $literal: value };
  }
  set.updatedAt = "$$NOW";
  return [{ $set: set }, RECOMPUTE_STATUS];
}

/** Edits one live product's details (see detailsUpdatePipeline). Null when it isn't this vendor's. */
export async function updateProductDetails(
  vendorId: string,
  productId: string,
  changes: Record<string, unknown>
): Promise<LeanProduct | null> {
  return (await VendorProduct.findOneAndUpdate(
    { _id: productId, vendorId, isActive: true },
    detailsUpdatePipeline(changes),
    { new: true, lean: true }
  )) as LeanProduct | null;
}

// ─── Order stock (plan steps 17-20) ─────────────────────────────────────────
//
// reserve   placing an order:        qtyReserved += q, only if q is still free
// release   rejecting / cancelling:  qtyReserved -= q
// dispatch  sending the goods:       qtyOnHand -= q and qtyReserved -= q
// return    goods back to the shop:  qtyOnHand += q (closing a short delivery)
//
// All lines of an order change together: if one line can't (only 3 left), the
// lines already changed are put back and nothing is recorded. With transactions
// the whole thing is one transaction; without, the putting back is done by hand.

export type OrderStockKind = "reserve" | "release" | "dispatch" | "return";

const r3 = (e: unknown) => ({ $round: [e, 3] });

interface OrderStockStep {
  /** extra condition, or null when the change always applies */
  cond: (q: number) => unknown | null;
  set: (q: number) => Record<string, unknown>;
  undo: (q: number) => Record<string, unknown>;
  /** signed qty for the StockMovement row */
  movementQty: (q: number) => number;
  /** reserve needs a live product; the others must work even after a product is removed */
  activeOnly: boolean;
}

const ORDER_STOCK: Record<OrderStockKind, OrderStockStep> = {
  reserve: {
    cond: (q) => ({ $gte: [r3({ $subtract: ["$qtyOnHand", "$qtyReserved"] }), q] }),
    set: (q) => ({ qtyReserved: r3({ $add: ["$qtyReserved", q] }) }),
    undo: (q) => ({ qtyReserved: { $max: [0, r3({ $subtract: ["$qtyReserved", q] })] } }),
    movementQty: (q) => q,
    activeOnly: true,
  },
  release: {
    cond: () => null,
    set: (q) => ({ qtyReserved: { $max: [0, r3({ $subtract: ["$qtyReserved", q] })] } }),
    undo: (q) => ({ qtyReserved: r3({ $add: ["$qtyReserved", q] }) }),
    movementQty: (q) => -q,
    activeOnly: false,
  },
  dispatch: {
    cond: (q) => ({ $and: [{ $gte: [r3("$qtyReserved"), q] }, { $gte: [r3("$qtyOnHand"), q] }] }),
    set: (q) => ({ qtyOnHand: r3({ $subtract: ["$qtyOnHand", q] }), qtyReserved: r3({ $subtract: ["$qtyReserved", q] }) }),
    undo: (q) => ({ qtyOnHand: r3({ $add: ["$qtyOnHand", q] }), qtyReserved: r3({ $add: ["$qtyReserved", q] }) }),
    movementQty: (q) => -q,
    activeOnly: false,
  },
  return: {
    cond: () => null,
    set: (q) => ({ qtyOnHand: r3({ $add: ["$qtyOnHand", q] }) }),
    undo: (q) => ({ qtyOnHand: { $max: [0, r3({ $subtract: ["$qtyOnHand", q] })] } }),
    movementQty: (q) => q,
    activeOnly: false,
  },
};

export type OrderStockResult =
  | { ok: true }
  | { ok: false; reason: "not_found"; productId: string }
  | { ok: false; reason: "short"; productId: string; name: string; unit: string; available: number };

class OrderStockAbort extends Error {
  constructor(readonly result: Exclude<OrderStockResult, { ok: true }>) {
    super("order stock change refused");
  }
}

/** Adds up repeated products and drops zero lines */
const mergeLines = (lines: { productId: string; qty: number }[]) => {
  const byId = new Map<string, number>();
  for (const l of lines) byId.set(String(l.productId), roundQty((byId.get(String(l.productId)) ?? 0) + l.qty));
  return [...byId].filter(([, q]) => q > 0).map(([productId, qty]) => ({ productId, qty }));
};

export async function applyOrderStock(input: {
  kind: OrderStockKind;
  vendorId: string;
  orderId: string;
  lines: { productId: string; qty: number }[];
  byUserId?: string;
  note?: string;
}): Promise<OrderStockResult> {
  const step = ORDER_STOCK[input.kind];
  const lines = mergeLines(input.lines);
  if (lines.length === 0) return { ok: true };

  const undoAll = async (done: { productId: string; qty: number }[]) => {
    for (const d of done) {
      await VendorProduct.updateOne({ _id: d.productId }, [{ $set: step.undo(d.qty) }, RECOMPUTE_STATUS]).catch((error: unknown) =>
        logger.error("Order stock change could not be undone", {
          kind: input.kind,
          orderId: input.orderId,
          productId: d.productId,
          qty: d.qty,
          error: error instanceof Error ? error.message : String(error),
        })
      );
    }
  };

  try {
    return await withOptionalTransaction(async (session?: ClientSession) => {
      const done: { productId: string; qty: number; product: LeanProduct }[] = [];
      for (const line of lines) {
        const filter: Record<string, unknown> = { _id: line.productId, vendorId: input.vendorId };
        if (step.activeOnly) filter.isActive = true;
        const cond = step.cond(line.qty);
        if (cond) filter.$expr = cond;

        const product = (await VendorProduct.findOneAndUpdate(filter, [{ $set: step.set(line.qty) }, RECOMPUTE_STATUS], {
          new: true,
          lean: true,
          session,
        })) as LeanProduct | null;

        if (!product) {
          const current = (await VendorProduct.findOne({ _id: line.productId, vendorId: input.vendorId })
            .select("name unit qtyOnHand qtyReserved isActive")
            .lean()
            .session(session ?? null)) as { name: string; unit: string; qtyOnHand: number; qtyReserved: number; isActive: boolean } | null;
          const failure: Exclude<OrderStockResult, { ok: true }> =
            !current || (step.activeOnly && !current.isActive)
              ? { ok: false, reason: "not_found", productId: line.productId }
              : {
                  ok: false,
                  reason: "short",
                  productId: line.productId,
                  name: current.name,
                  unit: current.unit,
                  available: Math.max(0, roundQty(current.qtyOnHand - current.qtyReserved)),
                };
          if (!session) await undoAll(done);
          throw new OrderStockAbort(failure);
        }
        done.push({ ...line, product });
      }

      try {
        await StockMovement.insertMany(
          done.map((d) => ({
            vendorId: input.vendorId,
            productId: d.productId,
            type: input.kind,
            qty: step.movementQty(d.qty),
            balanceAfter: d.product.qtyOnHand,
            reservedAfter: d.product.qtyReserved,
            refOrderId: input.orderId,
            note: input.note || undefined,
            byUserId: input.byUserId,
          })),
          { session }
        );
      } catch (error) {
        if (!session) await undoAll(done);
        throw error;
      }
      return { ok: true as const };
    });
  } catch (error) {
    if (error instanceof OrderStockAbort) return error.result;
    throw error;
  }
}
