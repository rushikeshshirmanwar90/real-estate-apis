import { Document, Model, model, models, Schema, Types } from "mongoose";

// A project's watchman and monthly salary. Each salary payment is an OtherCost entry
// carrying watchmanId and salaryMonth, so Spent, reports and partnerships count it.
export interface IWatchman extends Document {
  clientId?: Types.ObjectId;
  projectId: Types.ObjectId;
  name: string;
  phone?: string;
  /** Rupees a month */
  monthlySalary: number;
  /** false once the watchman has left; payments stay */
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const WatchmanSchema = new Schema<IWatchman>(
  {
    clientId: { type: Schema.Types.ObjectId, ref: "Client" },
    projectId: { type: Schema.Types.ObjectId, ref: "Projects", required: true },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    phone: { type: String, trim: true, match: [/^\d{10}$/, "phone must be 10 digits"] },
    monthlySalary: { type: Number, required: true, min: 1, max: 10_000_000 },
    active: { type: Boolean, default: true },
  },
  { timestamps: true }
);
WatchmanSchema.index({ projectId: 1, active: -1, createdAt: 1 });

export const Watchman: Model<IWatchman> =
  (models.Watchman as Model<IWatchman>) || model<IWatchman>("Watchman", WatchmanSchema);
