import { Document, Model, model, models, Schema, Types } from "mongoose";

// A builder flagging a shop (Xsite-Vendor-Plan.md step 25). One per builder
// company and shop (reporting again updates the reason), so the "3 reports
// hide the shop" rule counts different builders, not repeated taps.

export interface IVendorReport extends Document {
  vendorId: Types.ObjectId;
  clientId: Types.ObjectId;
  byUserId: Types.ObjectId;
  orderId?: Types.ObjectId;
  reason: string;
  /** When this builder last reported the shop; what the hold rule counts */
  reportedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const VendorReportSchema = new Schema<IVendorReport>(
  {
    vendorId: { type: Schema.Types.ObjectId, ref: "Vendor", required: true },
    clientId: { type: Schema.Types.ObjectId, ref: "Client", required: true },
    byUserId: { type: Schema.Types.ObjectId, ref: "LoginUser", required: true },
    orderId: { type: Schema.Types.ObjectId, ref: "MaterialOrder" },
    reason: { type: String, required: true, trim: true, minlength: 3, maxlength: 1000 },
    reportedAt: { type: Date, required: true },
  },
  { timestamps: true }
);

VendorReportSchema.index({ vendorId: 1, clientId: 1 }, { unique: true });

let VendorReport: Model<IVendorReport>;
try {
  VendorReport = (models.VendorReport as Model<IVendorReport>) || model<IVendorReport>("VendorReport", VendorReportSchema);
} catch {
  VendorReport = model<IVendorReport>("VendorReport", VendorReportSchema);
}

export { VendorReport };
