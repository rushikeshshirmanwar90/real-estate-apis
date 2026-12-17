import { Schema, Types } from "mongoose";
import { freshModel } from "@/lib/models/freshModel";

// Remembers a request that writes money, by its `requestId`, so the same request
// sent twice (double tap, weak network) is done once and the second answer
// repeats the first (plan step 9). Rows go after 30 days.

export interface IMoneyRequest {
  _id: Types.ObjectId;
  /** The company (or, where the body has none, the record) the request is about */
  scope: string;
  route: string;
  requestId: string;
  /** Hash of who sent it: the saved answer is repeated only to the same sign-in */
  callerHash: string;
  /** pending: running now. done: finished, answer saved. unknown: it failed in a way that may have saved money */
  state: "pending" | "done" | "unknown";
  statusCode?: number;
  contentType?: string;
  responseBody?: string;
  createdAt: Date;
  updatedAt: Date;
}

const MoneyRequestSchema = new Schema<IMoneyRequest>(
  {
    scope: { type: String, required: true },
    route: { type: String, required: true },
    requestId: { type: String, required: true, maxlength: 100 },
    callerHash: { type: String, required: true },
    state: { type: String, enum: ["pending", "done", "unknown"], default: "pending", required: true },
    statusCode: { type: Number },
    contentType: { type: String },
    responseBody: { type: String },
  },
  { timestamps: true }
);

MoneyRequestSchema.index({ scope: 1, route: 1, requestId: 1 }, { unique: true });
MoneyRequestSchema.index({ createdAt: 1 }, { expireAfterSeconds: 30 * 24 * 3600 });

export const MoneyRequest = freshModel<IMoneyRequest>("MoneyRequest", MoneyRequestSchema);
