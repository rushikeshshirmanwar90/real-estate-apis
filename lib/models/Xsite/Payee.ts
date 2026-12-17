import { Schema, Types } from "mongoose";
import { freshModel } from "@/lib/models/freshModel";

// One record for each vendor or contractor of a company (plan step 8).
// A batch's `contractor_name` is a vendor name, not a contractor.

export const PAYEE_TYPES = ["vendor", "contractor"] as const;
export type PayeeType = (typeof PAYEE_TYPES)[number];

export interface IPayee {
  _id: Types.ObjectId;
  clientId: Types.ObjectId;
  type: PayeeType;
  name: string;
  /** lowercase, extra spaces removed: "Shree  Traders" and "shree traders" are one vendor */
  nameKey: string;
  phone?: string;
  upiId?: string;
  /** Set when this vendor is a shop on Xsite */
  vendorId?: Types.ObjectId;
  /** Set for contractors */
  staffId?: Types.ObjectId;
  /** Set when the owner joined this vendor into another */
  mergedInto?: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

export const nameKeyOf = (name: string): string => name.trim().replace(/\s+/g, " ").toLowerCase();

const PayeeSchema = new Schema<IPayee>(
  {
    clientId: { type: Schema.Types.ObjectId, ref: "Client", required: true },
    type: { type: String, enum: PAYEE_TYPES, required: true },
    name: { type: String, required: true, trim: true, maxlength: 200 },
    nameKey: { type: String, required: true },
    phone: { type: String, trim: true },
    upiId: { type: String, trim: true },
    vendorId: { type: Schema.Types.ObjectId, ref: "Vendor" },
    staffId: { type: Schema.Types.ObjectId, ref: "Staff" },
    mergedInto: { type: Schema.Types.ObjectId, ref: "Payee" },
  },
  { timestamps: true }
);

PayeeSchema.pre("validate", function (next) {
  if (this.name) this.nameKey = nameKeyOf(this.name);
  next();
});

PayeeSchema.index({ clientId: 1, type: 1, nameKey: 1 }, { unique: true });
PayeeSchema.index({ clientId: 1, vendorId: 1 }, { sparse: true });

export const Payee = freshModel<IPayee>("Payee", PayeeSchema);
