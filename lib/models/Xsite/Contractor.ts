import { Schema, model, models } from "mongoose";

// A work of the contract with its own rate (payments plan, Step 16). Money is whole paise;
// quantities have up to 2 decimals. `billedQty` is what work bills (waiting or approved) already
// use of the plan: for a fixed work it is the paise billed. It is changed only by the contract
// work service, in one conditional update, so two bills sent together can't use the same sqft.
const WorkItemSchema = new Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 100 },
    unit: { type: String, enum: ["sqft", "rft", "cft", "point", "nos", "fixed"], required: true },
    rate: { type: Number, default: 0, min: 0 },
    qty: { type: Number, default: 1, min: 0 },
    amount: { type: Number, required: true, min: 0 },
    billedQty: { type: Number, default: 0, min: 0 },
    isActive: { type: Boolean, default: true },
    /** Quantity that will not be done (closed at settlement): not owed */
    closedQty: { type: Number, default: 0, min: 0 },
    rateHistory: {
      type: [
        {
          oldRate: Number,
          newRate: Number,
          oldQty: Number,
          newQty: Number,
          reason: String,
          changedBy: Schema.Types.ObjectId,
          at: { type: Date, default: Date.now },
        },
      ],
      default: [],
    },
  },
  { _id: true }
);

const ContractorSchema = new Schema(
  {
    projectId: {
      type: Schema.Types.ObjectId,
      ref: "Projects",
      required: true,
    },
    sectionId: {
      type: String,
      required: false,
    },
    /** Where the work is (Tower A, Tower B); empty = the whole project. `sectionId` stays for old apps */
    sectionIds: { type: [String], default: [] },
    /** The works with their rates. Old contracts have none until a work is added; `totalAmount` is still saved */
    workItems: { type: [WorkItemSchema], default: [] },
    /** Security money held back from each approved work bill (P4), 0 to 100; off at first */
    retentionPercent: { type: Number, default: 0, min: 0, max: 100 },
    startDate: { type: Date },
    endDate: { type: Date },
    /** Final settlement: what was decided and when */
    settlement: {
      type: new Schema(
        { at: Date, by: Schema.Types.ObjectId, reason: String, released: Number, writtenOff: Number, closedWorks: Number },
        { _id: false }
      ),
      required: false,
    },
    staffId: {
      type: Schema.Types.ObjectId,
      ref: "Staff",
      required: true,
    },
    contractType: {
      type: String,
      required: true,
    },
    paymentSchedule: {
      type: String,
      enum: ["daily", "weekly", "monthly"],
      default: "weekly",
    },
    totalAmount: {
      type: Number,
      required: true,
      min: 0,
    },
    usedAmount: {
      type: Number,
      default: 0,
      min: 0,
    },
    payments: {
      type: [
        {
          amount: {
            type: Number,
            required: true,
            min: 0,
          },
          paymentDate: {
            type: Date,
            default: Date.now,
          },
          paymentType: {
            type: String,
            enum: ["daily", "weekly", "monthly", "advance", "final"],
            required: true,
          },
          notes: {
            type: String,
            required: false,
          },
        },
      ],
      default: [],
    },
    totalPaid: {
      type: Number,
      default: 0,
      min: 0,
    },
    status: {
      type: String,
      enum: ["active", "completed"],
      default: "active",
    },
  },
  {
    timestamps: true,
  }
);

let Contractor;
try {
  if (models.Contractor) {
    Contractor = models.Contractor;
  } else {
    Contractor = model("Contractor", ContractorSchema);
  }
} catch (error) {
  Contractor = models.Contractor || model("Contractor", ContractorSchema);
}

export { Contractor };
