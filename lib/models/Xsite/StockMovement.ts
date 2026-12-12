import { Document, Model, model, models, Schema, Types } from "mongoose";
import { isConsistentMovement, MOVEMENT_TYPES, type MovementType } from "@/lib/services/vendorStock";

// One change to a vendor product's stock (Xsite-Vendor-Plan.md step 8): the
// history behind every quantity. Written in the same transaction as the product
// update (steps 10 and 17) and never changed afterwards.
//
//   inward    goods received            on hand +qty
//   adjust    count correction          on hand ±qty
//   reserve   held for a placed order   reserved +qty
//   release   order rejected/cancelled  reserved -qty
//   dispatch  reserved goods sent       on hand -qty, reserved -qty
//   return    goods came back           on hand +qty

export interface IStockMovement extends Document {
  vendorId: Types.ObjectId;
  productId: Types.ObjectId;
  type: MovementType;
  /** How much moved (always positive) */
  qty: number;
  /** Signed change to qtyOnHand and qtyReserved caused by this movement */
  onHandChange: number;
  reservedChange: number;
  /** qtyOnHand and qtyReserved right after this movement */
  balanceAfter: number;
  reservedAfter: number;
  refOrderId?: Types.ObjectId;
  note?: string;
  /** LoginUser id of whoever made the change (vendor staff now; builders for receipts later) */
  byUserId?: string;
  at: Date;
}

const StockMovementSchema = new Schema<IStockMovement>({
  vendorId: { type: Schema.Types.ObjectId, ref: "Vendor", required: true },
  productId: { type: Schema.Types.ObjectId, ref: "VendorProduct", required: true },
  type: { type: String, enum: MOVEMENT_TYPES, required: true },
  qty: { type: Number, required: true, validate: { validator: (v: number) => v > 0, message: "qty must be more than 0" } },
  onHandChange: { type: Number, required: true },
  reservedChange: { type: Number, required: true },
  balanceAfter: { type: Number, required: true, min: 0 },
  reservedAfter: { type: Number, required: true, min: 0 },
  refOrderId: { type: Schema.Types.ObjectId, ref: "MaterialOrder" },
  note: { type: String, trim: true, maxlength: 300 },
  byUserId: { type: String },
  at: { type: Date, default: () => new Date() },
});

// The changes must match the movement type, and the balances must be possible
StockMovementSchema.pre("validate", function (next) {
  // A missing or non-positive qty is reported by the field's own validator
  if (!(this.qty > 0)) return next();
  if (!isConsistentMovement(this)) {
    return next(new Error(`Stock movement "${this.type}" doesn't match its quantity changes`));
  }
  if (this.balanceAfter < this.reservedAfter) {
    return next(new Error("Stock on hand can't be less than the reserved quantity"));
  }
  next();
});

// History is append-only: refuse any update or delete through the model
const refuseChange = function (next: (err?: Error) => void) {
  next(new Error("Stock movements can't be changed or deleted; record a new movement instead"));
};
for (const op of ["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "deleteOne", "deleteMany", "findOneAndDelete"] as const) {
  StockMovementSchema.pre(op, refuseChange);
}
StockMovementSchema.pre("save", function (next) {
  if (!this.isNew) return refuseChange(next);
  next();
});

// A product's history, newest first
StockMovementSchema.index({ vendorId: 1, productId: 1, at: -1 });
// Movements for an order (steps 17-20)
StockMovementSchema.index({ refOrderId: 1 }, { sparse: true });

// Safe model registration to prevent re-registration during redeployment
let StockMovement: Model<IStockMovement>;
try {
  StockMovement = (models.StockMovement as Model<IStockMovement>) || model<IStockMovement>("StockMovement", StockMovementSchema);
} catch {
  StockMovement = model<IStockMovement>("StockMovement", StockMovementSchema);
}

export { StockMovement };
