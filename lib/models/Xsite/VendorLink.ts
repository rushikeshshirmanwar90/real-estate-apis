import { Document, Model, Schema, Types } from "mongoose";
import { freshModel } from "@/lib/models/freshModel";
import { bumpMarketplaceOnWrite } from "@/lib/services/marketplaceCache";
import { CONNECTION_STATUSES, type ConnectionStatus } from "@/lib/services/vendorConnection";

export type { ConnectionStatus };

// The relationship between one builder company (Client) and one vendor
// (Xsite-Vendor-Plan.md step 14).
//
// Connecting: a builder can only order from a shop it is connected to. The
// builder's owner or admin finds the shop (by name or address) and sends a
// request; the shop accepts or declines it in its Customers tab:
//   none ──request──▶ requested ──accept──▶ connected
//                         │  └──decline──▶ declined ──request again──▶ requested
//                         └──cancel (builder)──▶ none
// A supplier the builder invited is connected when it joins Xsite. Links made
// before this rule have no status and count as connected.
//
// Either side can block the other: blockedByClient (the builder hides the vendor)
// and blockedByVendor (the vendor refuses orders from the builder). A blocked pair
// never sees each other in search and can't place orders (steps 16 and 17).
// Money is whole paise.

export type LinkSource = "order" | "favourite" | "invite" | "block" | "request";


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
  /** Whether the builder may order from the shop (see the top of this file); missing = connected (old link) */
  status?: ConnectionStatus;
  /** The latest request: when, by whom, and an optional note to the shop */
  requestedAt?: Date;
  requestedByUserId?: string;
  requestedByName?: string;
  requestNote?: string;
  /** When the shop accepted or declined */
  respondedAt?: Date;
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
    source: { type: String, enum: ["order", "favourite", "invite", "block", "request"], default: "order" },
    // Only an accepted request (or an invite the shop joined from) connects a pair.
    // No default on purpose: links made before requests existed have no status and
    // count as connected (connectionOf); every new link is written with one.
    status: { type: String, enum: CONNECTION_STATUSES },
    requestedAt: { type: Date },
    requestedByUserId: { type: String },
    requestedByName: { type: String, trim: true, maxlength: 120 },
    requestNote: { type: String, trim: true, maxlength: 300 },
    respondedAt: { type: Date },
  },
  { timestamps: true }
);

VendorLinkSchema.index({ vendorId: 1, clientId: 1 }, { unique: true });
// A builder's suppliers, favourites first
VendorLinkSchema.index({ clientId: 1, isFavourite: -1, lastOrderAt: -1 });
// A vendor's customers, most recent first
VendorLinkSchema.index({ vendorId: 1, lastOrderAt: -1 });
// A vendor's waiting requests, newest first
VendorLinkSchema.index({ vendorId: 1, status: 1, requestedAt: -1 });

// Builders' marketplace searches are cached; any change here makes them stale (step 16)
bumpMarketplaceOnWrite(VendorLinkSchema);

// freshModel: a server running since before a schema change picks up the new fields
const VendorLink = freshModel<IVendorLink>("VendorLink", VendorLinkSchema);

export { VendorLink };
