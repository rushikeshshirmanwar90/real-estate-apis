import { Document, Model, model, models, Schema, Types } from "mongoose";

// The relationship between a builder company (Client) and a shop (Vendor)
// (Xsite-Vendor-Plan.md step 14). The marketplace is open (D1): no link is needed
// before ordering. A link is made on the builder's first order with the shop
// (step 17) or when an invited supplier goes live, and holds favourites, credit
// terms, blocks and running order totals.
//
// Blocking (decision 12 Dec 2026): each side has its own block and can undo only
// its own. Either block stops orders between them; `status` is "blocked" while
// either is set, and is worked out here so it can never disagree with the flags.
//
// Money is whole paise.

export type VendorLinkStatus = "active" | "blocked";
export type VendorLinkSource = "order" | "invite";

export interface IVendorLink extends Document {
  vendorId: Types.ObjectId;
  clientId: Types.ObjectId;
  status: VendorLinkStatus;
  /** Builder's block: this shop can't receive their orders */
  blockedByClient: boolean;
  /** Shop's block: this builder can't order from them */
  blockedByVendor: boolean;
  /** Builder's favourite supplier */
  isFavourite: boolean;
  /** paise; 0 = no credit, pay on delivery */
  creditLimit: number;
  /** days to pay; 0 = no credit */
  creditDays: number;
  source: VendorLinkSource;
  firstOrderAt?: Date;
  lastOrderAt?: Date;
  orderCount: number;
  /** paise, all received orders */
  totalValue: number;
  createdAt: Date;
  updatedAt: Date;
}

/** ₹1 crore in paise: a sanity cap for a credit limit */
export const MAX_CREDIT_LIMIT = 1_000_000_000;
export const MAX_CREDIT_DAYS = 180;

const wholeNumber = (max: number) => ({
  validator: (v: number) => Number.isInteger(v) && v >= 0 && v <= max,
  message: `{PATH} must be a whole number from 0 to ${max}`,
});

const VendorLinkSchema = new Schema<IVendorLink>(
  {
    vendorId: { type: Schema.Types.ObjectId, ref: "Vendor", required: true },
    clientId: { type: Schema.Types.ObjectId, ref: "Client", required: true },
    status: { type: String, enum: ["active", "blocked"], default: "active", required: true },
    blockedByClient: { type: Boolean, default: false },
    blockedByVendor: { type: Boolean, default: false },
    isFavourite: { type: Boolean, default: false },
    creditLimit: { type: Number, default: 0, validate: wholeNumber(MAX_CREDIT_LIMIT) },
    creditDays: { type: Number, default: 0, validate: wholeNumber(MAX_CREDIT_DAYS) },
    source: { type: String, enum: ["order", "invite"], default: "order" },
    firstOrderAt: { type: Date },
    lastOrderAt: { type: Date },
    orderCount: { type: Number, default: 0, min: 0 },
    totalValue: { type: Number, default: 0, min: 0 },
  },
  { timestamps: true }
);

/** "blocked" while either side has blocked the other */
export const linkStatus = (link: { blockedByClient?: boolean; blockedByVendor?: boolean }): VendorLinkStatus =>
  link.blockedByClient || link.blockedByVendor ? "blocked" : "active";

VendorLinkSchema.pre("validate", function (next) {
  this.status = linkStatus(this);
  next();
});

// One link per builder company and shop
VendorLinkSchema.index({ vendorId: 1, clientId: 1 }, { unique: true });
// Builder's "My suppliers" (favourites first)
VendorLinkSchema.index({ clientId: 1, isFavourite: -1, lastOrderAt: -1 });
// Shop's Customers tab
VendorLinkSchema.index({ vendorId: 1, lastOrderAt: -1 });

// Safe model registration to prevent re-registration during redeployment
let VendorLink: Model<IVendorLink>;
try {
  VendorLink = (models.VendorLink as Model<IVendorLink>) || model<IVendorLink>("VendorLink", VendorLinkSchema);
} catch {
  VendorLink = model<IVendorLink>("VendorLink", VendorLinkSchema);
}

export { VendorLink };
