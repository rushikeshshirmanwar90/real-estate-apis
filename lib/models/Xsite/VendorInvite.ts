import { Document, Model, model, models, Schema, Types } from "mongoose";

// A builder inviting a supplier they already buy from to join Xsite
// (Xsite-Vendor-Plan.md step 14). When a shop with the same email or phone goes
// live, the invite is marked joined and the shop becomes the builder's favourite.

export type InviteStatus = "pending" | "joined" | "cancelled";

export interface IVendorInvite extends Document {
  clientId: Types.ObjectId;
  /** LoginUser _id of whoever sent it */
  invitedBy: Types.ObjectId;
  name: string;
  phone?: string;
  email?: string;
  status: InviteStatus;
  vendorId?: Types.ObjectId;
  joinedAt?: Date;
  emailSentAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const VendorInviteSchema = new Schema<IVendorInvite>(
  {
    clientId: { type: Schema.Types.ObjectId, ref: "Client", required: true },
    invitedBy: { type: Schema.Types.ObjectId, ref: "LoginUser", required: true },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    phone: { type: String, trim: true, match: [/^\d{10}$/, "phone must be 10 digits"] },
    email: { type: String, trim: true, lowercase: true, maxlength: 200 },
    status: { type: String, enum: ["pending", "joined", "cancelled"], default: "pending" },
    vendorId: { type: Schema.Types.ObjectId, ref: "Vendor" },
    joinedAt: { type: Date },
    emailSentAt: { type: Date },
  },
  { timestamps: true }
);

VendorInviteSchema.pre("validate", function () {
  if (!this.phone && !this.email) this.invalidate("phone", "An invite needs a phone number or an email");
});

VendorInviteSchema.index({ clientId: 1, status: 1, createdAt: -1 });
// Matching a shop that goes live
VendorInviteSchema.index({ email: 1, status: 1 }, { partialFilterExpression: { email: { $type: "string" } } });
VendorInviteSchema.index({ phone: 1, status: 1 }, { partialFilterExpression: { phone: { $type: "string" } } });

let VendorInvite: Model<IVendorInvite>;
try {
  VendorInvite =
    (models.VendorInvite as Model<IVendorInvite>) || model<IVendorInvite>("VendorInvite", VendorInviteSchema);
} catch {
  VendorInvite = model<IVendorInvite>("VendorInvite", VendorInviteSchema);
}

export { VendorInvite };
