import { Document, Model, model, models, Schema, Types } from "mongoose";
import { bumpMarketplaceOnWrite } from "@/lib/services/marketplaceCache";

// The relationship between one builder company (Client) and one vendor
// (Xsite-Vendor-Plan.md step 14). The marketplace is open (plan D1): no link is
// needed to order. A link is made automatically on the first order, when the
// builder favourites or blocks a vendor, or when an invited supplier goes live.
//
// Either side can block the other: blockedByClient (the builder hides the vendor)
// and blockedByVendor (the vendor refuses orders from the builder). A blocked pair
// never sees each other in search and can't place orders (steps 16 and 17).
// Money is whole paise.

export type LinkSource = "order" | "favourite" | "invite" | "block";

export interface IVendorLink extends Document {
  vendorId: Types.ObjectId;
  clientId: Types.ObjectId;
  isFavourite: boolean;
  blockedByClient: boolean;
  blockedByVendor: boolean;
  /** paise the builder may owe at once; 0 = no credit (enforced in plan step 29) */
  creditLimit: number;
  /** days to pay; 0 = pay on delivery */
  creditDays: number;
  firstOrderAt?: Date;
  lastOrderAt?: Date;
  orderCount: number;
  /** paise, all received orders */
  totalValue: number;
  /** How the link started */
  source: LinkSource;
  createdAt: Date;
  updatedAt: Date;
}

const wholePaise = {
  validator: (v: number) => Number.isInteger(v) && v >= 0,
  message: "{PATH} must be a whole number of paise, 0 or more",
};

const VendorLinkSchema = new Schema<IVendorLink>(
  {
    vendorId: { type: Schema.Types.ObjectId, ref: "Vendor", required: true },
    clientId: { type: Schema.Types.ObjectId, ref: "Client", required: true },
    isFavourite: { type: Boolean, default: false },
    blockedByClient: { type: Boolean, default: false },
    blockedByVendor: { type: Boolean, default: false },
    creditLimit: { type: Number, default: 0, validate: wholePaise },
    creditDays: { type: Number, default: 0, min: 0, max: 180 },
    firstOrderAt: { type: Date },
    lastOrderAt: { type: Date },
    orderCount: { type: Number, default: 0, min: 0 },
    totalValue: { type: Number, default: 0, validate: wholePaise },
    source: { type: String, enum: ["order", "favourite", "invite", "block"], default: "order" },
  },
  { timestamps: true }
);

VendorLinkSchema.index({ vendorId: 1, clientId: 1 }, { unique: true });
// A builder's suppliers, favourites first
VendorLinkSchema.index({ clientId: 1, isFavourite: -1, lastOrderAt: -1 });
// A vendor's customers, most recent first
VendorLinkSchema.index({ vendorId: 1, lastOrderAt: -1 });

// Builders' marketplace searches are cached; any change here makes them stale (step 16)
bumpMarketplaceOnWrite(VendorLinkSchema);

let VendorLink: Model<IVendorLink>;
try {
  VendorLink = (models.VendorLink as Model<IVendorLink>) || model<IVendorLink>("VendorLink", VendorLinkSchema);
} catch {
  VendorLink = model<IVendorLink>("VendorLink", VendorLinkSchema);
}

export { VendorLink };
