import { Document, Model, model, models, Schema, Types } from "mongoose";

// A builder company inviting a supplier it already buys from to join Xsite
// (Xsite-Vendor-Plan.md step 14). Sent by SMS (MSG91) and/or email. When a shop
// with the same phone or email goes live, every open invite for it becomes a
// favourite VendorLink for the inviting builder and is marked "joined".

export type VendorInviteStatus = "sent" | "joined";

export interface IVendorInvite extends Document {
  clientId: Types.ObjectId;
  /** LoginUser who sent it (the company owner) */
  invitedBy: Types.ObjectId;
  /** Shop or person name, as the builder knows them */
  name: string;
  /** 10 digits, no country code */
  phone?: string;
  email?: string;
  status: VendorInviteStatus;
  /** Which channels went out the last time it was sent */
  sentBy: { sms: boolean; email: boolean };
  sendCount: number;
  lastSentAt: Date;
  vendorId?: Types.ObjectId;
  joinedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const VendorInviteSchema = new Schema<IVendorInvite>(
  {
    clientId: { type: Schema.Types.ObjectId, ref: "Client", required: true },
    invitedBy: { type: Schema.Types.ObjectId, ref: "LoginUser", required: true },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    phone: { type: String, trim: true, match: [/^\d{10}$/, "phone must be 10 digits"] },
    email: { type: String, trim: true, lowercase: true },
    status: { type: String, enum: ["sent", "joined"], default: "sent", required: true },
    sentBy: {
      sms: { type: Boolean, default: false },
      email: { type: Boolean, default: false },
    },
    sendCount: { type: Number, default: 1, min: 0 },
    lastSentAt: { type: Date, required: true, default: () => new Date() },
    vendorId: { type: Schema.Types.ObjectId, ref: "Vendor" },
    joinedAt: { type: Date },
  },
  { timestamps: true }
);

VendorInviteSchema.pre("validate", function (next) {
  if (!this.phone && !this.email) this.invalidate("phone", "An invite needs a phone number or an email");
  next();
});

// One invite per company and contact
VendorInviteSchema.index({ clientId: 1, phone: 1 }, { unique: true, partialFilterExpression: { phone: { $type: "string" } } });
VendorInviteSchema.index({ clientId: 1, email: 1 }, { unique: true, partialFilterExpression: { email: { $type: "string" } } });
// Matching open invites when a shop goes live
VendorInviteSchema.index({ status: 1, phone: 1 });
VendorInviteSchema.index({ status: 1, email: 1 });

// Safe model registration to prevent re-registration during redeployment
let VendorInvite: Model<IVendorInvite>;
try {
  VendorInvite = (models.VendorInvite as Model<IVendorInvite>) || model<IVendorInvite>("VendorInvite", VendorInviteSchema);
} catch {
  VendorInvite = model<IVendorInvite>("VendorInvite", VendorInviteSchema);
}

export { VendorInvite };
