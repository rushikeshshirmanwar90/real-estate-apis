import { Schema, Types } from "mongoose";
import { freshModel } from "@/lib/models/freshModel";

// What you paid (plan step 8). Never edited and never deleted: a mistake gets a
// reversal entry (`reversesId`). Money is whole paise. Money not yet linked to a
// bill is the advance: amount - sum(allocations).
// Only two fields change after saving: `allocations` (an advance used later adds
// one) and `reversedBy` (set once, when a reversal is made).

export const PAYMENT_METHODS = ["cash", "upi", "bank", "cheque", "other"] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

export interface IAllocation {
  billId: Types.ObjectId;
  projectId: Types.ObjectId;
  /** paise */
  amount: number;
  at?: Date;
}

export interface IPayeePayment {
  _id: Types.ObjectId;
  clientId: Types.ObjectId;
  payeeId: Types.ObjectId;
  /** paise, above 0 (a reversal repeats the amount it undoes) */
  amount: number;
  date: Date;
  method: PaymentMethod;
  reference?: string;
  note?: string;
  proof?: string;
  allocations: IAllocation[];
  /** The site, when some of the money is an advance */
  advanceProjectId?: Types.ObjectId;
  /** Partner or pool, on partnership sites */
  paidBy?: { type: "partner"; partnerId: string } | { type: "pool" };
  recordedBy: Types.ObjectId;
  requestId?: string;
  /** Set only on a reversal: the payment it undoes */
  reversesId?: Types.ObjectId;
  reason?: string;
  /** Set once on a payment that has been reversed */
  reversedBy?: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const wholePaise = {
  validator: (v: number) => Number.isInteger(v) && v >= 0,
  message: "{PATH} must be a whole number of paise, 0 or more",
};

const AllocationSchema = new Schema<IAllocation>(
  {
    billId: { type: Schema.Types.ObjectId, ref: "Bill", required: true },
    projectId: { type: Schema.Types.ObjectId, ref: "Projects", required: true },
    amount: { type: Number, required: true, min: 1, validate: wholePaise },
    at: { type: Date, default: () => new Date() },
  },
  { _id: false }
);

const PayeePaymentSchema = new Schema<IPayeePayment>(
  {
    clientId: { type: Schema.Types.ObjectId, ref: "Client", required: true },
    payeeId: { type: Schema.Types.ObjectId, ref: "Payee", required: true },
    amount: { type: Number, required: true, min: 1, validate: wholePaise },
    date: { type: Date, required: true, default: () => new Date() },
    method: { type: String, enum: PAYMENT_METHODS, required: true },
    reference: { type: String, trim: true, maxlength: 100 },
    note: { type: String, trim: true, maxlength: 500 },
    proof: { type: String },
    allocations: { type: [AllocationSchema], default: [] },
    advanceProjectId: { type: Schema.Types.ObjectId, ref: "Projects" },
    paidBy: { type: new Schema({ type: { type: String, enum: ["partner", "pool"] }, partnerId: String }, { _id: false }) },
    recordedBy: { type: Schema.Types.ObjectId, required: true },
    requestId: { type: String, trim: true, maxlength: 100 },
    reversesId: { type: Schema.Types.ObjectId, ref: "PayeePayment" },
    reason: { type: String, trim: true, maxlength: 500 },
    reversedBy: { type: Schema.Types.ObjectId, ref: "PayeePayment" },
  },
  { timestamps: true }
);

PayeePaymentSchema.pre("validate", function (next) {
  if (this.reversesId && !this.reason) this.invalidate("reason", "a reversal needs a reason");
  next();
});

// Unique only where the field is set
PayeePaymentSchema.index(
  { clientId: 1, requestId: 1 },
  { unique: true, partialFilterExpression: { requestId: { $type: "string" } } }
);
PayeePaymentSchema.index({ reversesId: 1 }, { unique: true, partialFilterExpression: { reversesId: { $type: "objectId" } } });
PayeePaymentSchema.index({ clientId: 1, date: -1 });
PayeePaymentSchema.index({ payeeId: 1, date: -1 });

export const PayeePayment = freshModel<IPayeePayment>("PayeePayment", PayeePaymentSchema);
