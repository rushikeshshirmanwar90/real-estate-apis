import { Schema, Types } from "mongoose";
import { freshModel } from "@/lib/models/freshModel";

// A company asking a registered staff member to join its team. The staff member
// is linked to the company only when they accept (lib/services/staffRequests.ts).

export type StaffRequestStatus = "pending" | "accepted" | "declined" | "cancelled";

export interface IStaffRequest {
  _id: Types.ObjectId;
  clientId: Types.ObjectId;
  staffId: Types.ObjectId;
  /** LoginUser _id of whoever sent it */
  requestedBy: Types.ObjectId;
  status: StaffRequestStatus;
  respondedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const StaffRequestSchema = new Schema<IStaffRequest>(
  {
    clientId: { type: Schema.Types.ObjectId, ref: "Client", required: true },
    staffId: { type: Schema.Types.ObjectId, ref: "Staff", required: true },
    requestedBy: { type: Schema.Types.ObjectId, ref: "LoginUser", required: true },
    status: { type: String, enum: ["pending", "accepted", "declined", "cancelled"], default: "pending" },
    respondedAt: { type: Date },
  },
  { timestamps: true }
);

// One open request per company and staff member, even when two are sent at once
StaffRequestSchema.index(
  { clientId: 1, staffId: 1 },
  { unique: true, partialFilterExpression: { status: "pending" } }
);
StaffRequestSchema.index({ clientId: 1, status: 1, createdAt: -1 });
StaffRequestSchema.index({ staffId: 1, status: 1, createdAt: -1 });

export const StaffRequest = freshModel<IStaffRequest>("StaffRequest", StaffRequestSchema);
