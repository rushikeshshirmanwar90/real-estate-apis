import type { ClientSession } from "mongoose";
import connect from "@/lib/db";
import { StockMovement, type IStockMovement } from "@/lib/models/Xsite/StockMovement";
import { VendorProduct } from "@/lib/models/Xsite/VendorProduct";
import { withOptionalTransaction } from "@/lib/utils/transaction-helper";
import {
  applyMovement,
  movementChanges,
  stockGuard,
  stockUpdatePipeline,
  type MovementType,
} from "@/lib/services/vendorStock";
import type { ProductSource } from "@/lib/services/vendorProducts";

// Every change to a vendor product's stock goes through here (Xsite-Vendor-Plan.md
// step 10; orders use it from step 17): the product is updated atomically (see
// stockGuard / stockUpdatePipeline) and a StockMovement is written in the same
// transaction, so the history always explains the quantity.

export interface StockChangeInput {
  vendorId: string;
  productId: string;
  type: MovementType;
  qty: number;
  /** adjust only */
  direction?: "up" | "down";
  note?: string;
  byUserId?: string;
  refOrderId?: string;
  /**
   * Stock-take corrections: only apply if qtyOnHand is still this value, so a
   * change landing in between isn't silently overwritten by an old count.
   */
  expectOnHand?: number;
}

export type StockChangeResult =
  | { ok: true; product: ProductSource; movement: IStockMovement }
  | { ok: false; status: 404 | 409; message: string };

const NOT_FOUND = "Product not found";

/**
 * Applies one stock movement. Refuses (409) anything that would take stock below
 * zero or below what open orders have reserved; 404 for a product that isn't this
 * vendor's or has been removed.
 */
export const applyStockChange = async (input: StockChangeInput, outer?: ClientSession): Promise<StockChangeResult> => {
  const change = movementChanges(input.type, input.qty, input.direction);
  await connect();

  const run = async (session?: ClientSession): Promise<StockChangeResult> => {
    const opts = session ? { session } : {};
    const filter = { _id: input.productId, vendorId: input.vendorId, isActive: true };

    const guard = {
      ...filter,
      ...stockGuard(change),
      ...(input.expectOnHand !== undefined ? { qtyOnHand: input.expectOnHand } : {}),
    };
    const updated = (await VendorProduct.findOneAndUpdate(guard, stockUpdatePipeline(change), {
      ...opts,
      new: true,
    }).lean()) as unknown as ProductSource | null;

    if (!updated) {
      // Why not: missing, or the change isn't allowed with the stock as it is now
      const current = (await VendorProduct.findOne(filter, null, opts).select("qtyOnHand qtyReserved").lean()) as {
        qtyOnHand?: number;
        qtyReserved?: number;
      } | null;
      if (!current) return { ok: false, status: 404, message: NOT_FOUND };
      if (input.expectOnHand !== undefined && current.qtyOnHand !== input.expectOnHand) {
        return { ok: false, status: 409, message: `Stock changed to ${current.qtyOnHand ?? 0} while you were counting. Check the count and try again.` };
      }
      const check = applyMovement({ qtyOnHand: current.qtyOnHand ?? 0, qtyReserved: current.qtyReserved ?? 0 }, change);
      return { ok: false, status: 409, message: check.ok ? "Stock changed at the same moment. Please try again." : check.reason };
    }

    const movementDoc = {
      vendorId: input.vendorId,
      productId: input.productId,
      type: input.type,
      qty: Math.abs(change.onHandChange) || Math.abs(change.reservedChange),
      onHandChange: change.onHandChange,
      reservedChange: change.reservedChange,
      balanceAfter: updated.qtyOnHand ?? 0,
      reservedAfter: updated.qtyReserved ?? 0,
      ...(input.note ? { note: input.note } : {}),
      ...(input.byUserId ? { byUserId: input.byUserId } : {}),
      ...(input.refOrderId ? { refOrderId: input.refOrderId } : {}),
    };

    try {
      const [movement] = await StockMovement.create([movementDoc], opts);
      return { ok: true, product: updated, movement };
    } catch (error) {
      // Without a replica set there is no transaction to roll back: undo the
      // product change so the quantity and the history never disagree
      if (!session) {
        const undo = { onHandChange: -change.onHandChange, reservedChange: -change.reservedChange };
        await VendorProduct.findOneAndUpdate(filter, stockUpdatePipeline(undo)).catch(() => undefined);
      }
      throw error;
    }
  };

  // Part of a bigger transaction (an order), or its own
  return outer ? run(outer) : withOptionalTransaction(run);
};
