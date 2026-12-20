import { Schema, Types } from "mongoose";
import { freshModel } from "@/lib/models/freshModel";

// What you owe (plan step 8). Changes only by a discount, a cancel (void) or a
// payment; `paid` is written only by the money service. All money is whole paise.
// Due = total - discount - held - paid.

export const BILL_KINDS = ["material", "shop_order", "work"] as const;
export const BILL_STATUSES = ["submitted", "rejected", "open", "paid", "void"] as const;
export type BillKind = (typeof BILL_KINDS)[number];
export type BillStatus = (typeof BILL_STATUSES)[number];

export interface IBillItem {
  name: string;
  unit?: string;
  specs?: Record<string, string>;
  /** name + unit + specs, the same rule as materialGroupKey */
  materialKey?: string;
  qty?: number;
  /** paise */
  rate?: number;
  /** paise */
  amount: number;
  batchId?: Types.ObjectId;
  workItemId?: Types.ObjectId;
  /** Work bills: what the sender wrote, kept beside the approved `qty` / `amount` */
  sentQty?: number;
  /** paise, work bills */
  sentAmount?: number;
}

export interface IBill {
  _id: Types.ObjectId;
  clientId: Types.ObjectId;
  projectId: Types.ObjectId;
  payeeId: Types.ObjectId;
  kind: BillKind;
  items: IBillItem[];
  contractId?: Types.ObjectId;
  orderId?: Types.ObjectId;
  billNo?: string;
  billDate: Date;
  photos: string[];
  total: number;
  discount: number;
  held: number;
  paid: number;
  status: BillStatus;
  /** Unique per company: the same purchase never creates two bills */
  sourceKey?: string;
  inSpent?: boolean;
  voidReason?: string;
  discountReason?: string;
  /** Work bills: why it was rejected, who approved it and when, the note and place the sender wrote */
  rejectReason?: string;
  approvedBy?: Types.ObjectId;
  approvedAt?: Date;
  note?: string;
  /** paise: the total the sender asked for, kept when the approver corrects the quantities */
  sentTotal?: number;
  createdBy?: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const wholePaise = {
  validator: (v: number) => Number.isInteger(v) && v >= 0,
  message: "{PATH} must be a whole number of paise, 0 or more",
};

const BillItemSchema = new Schema<IBillItem>(
  {
    name: { type: String, required: true, trim: true, maxlength: 200 },
    unit: { type: String, trim: true },
    specs: { type: Map, of: String },
    materialKey: { type: String },
    qty: { type: Number, min: 0 },
    rate: { type: Number, validate: wholePaise },
    amount: { type: Number, required: true, validate: wholePaise },
    batchId: { type: Schema.Types.ObjectId },
    workItemId: { type: Schema.Types.ObjectId },
    sentQty: { type: Number, min: 0 },
    sentAmount: { type: Number, validate: wholePaise },
  },
  { _id: false }
);

const BillSchema = new Schema<IBill>(
  {
    clientId: { type: Schema.Types.ObjectId, ref: "Client", required: true },
    projectId: { type: Schema.Types.ObjectId, ref: "Projects", required: true },
    payeeId: { type: Schema.Types.ObjectId, ref: "Payee", required: true },
    kind: { type: String, enum: BILL_KINDS, required: true },
    items: { type: [BillItemSchema], default: [] },
    contractId: { type: Schema.Types.ObjectId, ref: "Contractor" },
    orderId: { type: Schema.Types.ObjectId, ref: "MaterialOrder" },
    billNo: { type: String, trim: true, maxlength: 60 },
    billDate: { type: Date, required: true, default: () => new Date() },
    photos: { type: [String], default: [] },
    total: { type: Number, required: true, validate: wholePaise },
    discount: { type: Number, default: 0, validate: wholePaise },
    held: { type: Number, default: 0, validate: wholePaise },
    paid: { type: Number, default: 0, validate: wholePaise },
    status: { type: String, enum: BILL_STATUSES, default: "open", required: true },
    sourceKey: { type: String },
    /** An approved work bill whose amount (less discount) is counted in the project's Spent */
    inSpent: { type: Boolean },
    voidReason: { type: String, trim: true, maxlength: 500 },
    discountReason: { type: String, trim: true, maxlength: 500 },
    rejectReason: { type: String, trim: true, maxlength: 500 },
    approvedBy: { type: Schema.Types.ObjectId },
    approvedAt: { type: Date },
    note: { type: String, trim: true, maxlength: 500 },
    sentTotal: { type: Number, validate: wholePaise },
    createdBy: { type: Schema.Types.ObjectId },
  },
  { timestamps: true }
);

BillSchema.pre("validate", function (next) {
  if (this.discount + this.held + this.paid > this.total) {
    this.invalidate("paid", "discount + held + paid is above the total");
  }
  next();
});

// Unique only where a sourceKey is set
BillSchema.index({ clientId: 1, sourceKey: 1 }, { unique: true, partialFilterExpression: { sourceKey: { $type: "string" } } });
BillSchema.index({ clientId: 1, status: 1 });
BillSchema.index({ payeeId: 1, billDate: 1 });
BillSchema.index({ projectId: 1, "items.materialKey": 1 });

export const Bill = freshModel<IBill>("Bill", BillSchema);
