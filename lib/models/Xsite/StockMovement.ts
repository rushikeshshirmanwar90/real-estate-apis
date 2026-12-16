import { Document, Model, Schema, Types } from "mongoose";
import { freshModel } from "@/lib/models/freshModel";

// Every change to a vendor product's stock, newest last (Xsite-Vendor-Plan.md, step 8).
// Written only by lib/services/vendorStock.ts, in the same transaction as the change.
//
// qty is signed: the change made by this movement.
//   inward, adjust, dispatch, return  change qtyOnHand   (dispatch is negative)
//   reserve, release                  change qtyReserved (release is negative)
// balanceAfter / reservedAfter are the product's numbers right after the change,
// so the history can be read without adding up every row.

export type StockMovementType = "inward" | "adjust" | "reserve" | "release" | "dispatch" | "return";
export const STOCK_MOVEMENT_TYPES: StockMovementType[] = ["inward", "adjust", "reserve", "release", "dispatch", "return"];

export interface IStockMovement extends Document {
  vendorId: Types.ObjectId;
  productId: Types.ObjectId;
  type: StockMovementType;
  qty: number;
  balanceAfter: number;
  reservedAfter: number;
  refOrderId?: Types.ObjectId;
  /** inward only: what the shop paid per unit for this lot, in paise */
  unitCost?: number;
  note?: string;
  /** LoginUser _id of whoever made the change */
  byUserId?: Types.ObjectId;
  at: Date;
}

const StockMovementSchema = new Schema<IStockMovement>({
  vendorId: { type: Schema.Types.ObjectId, ref: "Vendor", required: true },
  productId: { type: Schema.Types.ObjectId, ref: "VendorProduct", required: true },
  type: { type: String, enum: STOCK_MOVEMENT_TYPES, required: true },
  qty: {
    type: Number,
    required: true,
    validate: { validator: (v: number) => Number.isFinite(v) && v !== 0, message: "qty must be a non-zero number" },
  },
  balanceAfter: { type: Number, required: true, min: 0 },
  reservedAfter: { type: Number, required: true, min: 0 },
  refOrderId: { type: Schema.Types.ObjectId, ref: "MaterialOrder" },
  unitCost: { type: Number, min: 0 },
  note: { type: String, trim: true, maxlength: 300 },
  byUserId: { type: Schema.Types.ObjectId, ref: "LoginUser" },
  at: { type: Date, default: Date.now, required: true },
});

// A product's history, newest first
StockMovementSchema.index({ vendorId: 1, productId: 1, at: -1 });

const StockMovement: Model<IStockMovement> = freshModel<IStockMovement>("StockMovement", StockMovementSchema);

export { StockMovement };
