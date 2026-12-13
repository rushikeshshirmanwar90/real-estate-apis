import { Document, Model, model, models, Schema, Types } from "mongoose";

// A builder's rating of a shop after receiving an order (Xsite-Vendor-Plan.md
// step 25). One review per order, only once the order is received.

export interface IVendorReview extends Document {
  vendorId: Types.ObjectId;
  orderId: Types.ObjectId;
  clientId: Types.ObjectId;
  /** LoginUser who wrote it */
  byUserId: Types.ObjectId;
  rating: number;
  onTime: boolean;
  qualityOk: boolean;
  comment?: string;
  createdAt: Date;
}

const VendorReviewSchema = new Schema<IVendorReview>(
  {
    vendorId: { type: Schema.Types.ObjectId, ref: "Vendor", required: true },
    orderId: { type: Schema.Types.ObjectId, ref: "MaterialOrder", required: true },
    clientId: { type: Schema.Types.ObjectId, ref: "Client", required: true },
    byUserId: { type: Schema.Types.ObjectId, ref: "LoginUser", required: true },
    rating: {
      type: Number,
      required: true,
      validate: { validator: (v: number) => Number.isInteger(v) && v >= 1 && v <= 5, message: "rating must be 1 to 5" },
    },
    onTime: { type: Boolean, required: true },
    qualityOk: { type: Boolean, required: true },
    comment: { type: String, trim: true, maxlength: 1000 },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

VendorReviewSchema.index({ orderId: 1 }, { unique: true });
VendorReviewSchema.index({ vendorId: 1, createdAt: -1 });

let VendorReview: Model<IVendorReview>;
try {
  VendorReview = (models.VendorReview as Model<IVendorReview>) || model<IVendorReview>("VendorReview", VendorReviewSchema);
} catch {
  VendorReview = model<IVendorReview>("VendorReview", VendorReviewSchema);
}

export { VendorReview };
