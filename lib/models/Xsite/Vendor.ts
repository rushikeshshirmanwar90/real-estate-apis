import { Document, Model, Schema } from "mongoose";
import { freshModel } from "@/lib/models/freshModel";
import { bumpMarketplaceOnWrite } from "@/lib/services/marketplaceCache";

// A shop that sells construction material to builders (Xsite-Vendor-Plan.md, step 2).
// The login itself is a LoginUser with userType "vendor" and the same email; this
// record holds the shop details. Vendors are not companies: they never get clientIds.
//
// Going live (plan decisions D2/D3): status starts as "setup" and becomes "active"
// automatically when the owner logs in, which proves the email (tryGoLive). The
// GSTIN is optional. Only the super-admin sets "suspended".
//
// Money is stored as whole paise (₹1 = 100) so sums never pick up float errors.

export type VendorStatus = "setup" | "active" | "suspended";
export const VENDOR_STATUSES: VendorStatus[] = ["setup", "active", "suspended"];

export const DEFAULT_DELIVERY_RADIUS_KM = 15;

export interface IVendor extends Document {
  shopName: string;
  ownerName: string;
  email: string;
  phone: string;
  gstin?: string;
  address: {
    line: string;
    city: string;
    state: string;
    pincode: string;
  };
  /** GeoJSON point; coordinates are [longitude, latitude] */
  location: { type: "Point"; coordinates: [number, number] };
  categories: string[];
  deliveryRadiusKm: number;
  /** paise; 0 = no minimum */
  minOrderValue: number;
  /** paise; 0 = free delivery */
  deliveryCharge: number;
  upiId?: string;
  bank?: { name?: string; account?: string; ifsc?: string };
  status: VendorStatus;
  /** Set when the vendor proves they own the email (OTP, then password set) */
  emailVerifiedAt?: Date;
  liveAt?: Date;
  suspendedAt?: Date;
  suspendedReason?: string;
  ratingAvg: number;
  ratingCount: number;
  reportCount: number;
  /** Short number in order numbers (VND-0042-…), given on the first order (step 15) */
  code?: number;
  /** Set when 3+ builders report the shop: hidden from builders until the super-admin reviews it (step 25) */
  reportHoldAt?: Date;
  /** Reports before this were reviewed by the super-admin and no longer count */
  reportsClearedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const isWholePaise = {
  validator: (v: number) => Number.isInteger(v) && v >= 0,
  message: "{PATH} must be a whole number of paise, 0 or more",
};

// An empty GSTIN means "not added yet"; store it as missing so the unique index ignores it
const optionalUpper = (v: unknown) => {
  if (typeof v !== "string") return undefined;
  const trimmed = v.trim().toUpperCase();
  return trimmed || undefined;
};

const PointSchema = new Schema(
  {
    type: { type: String, enum: ["Point"], default: "Point", required: true },
    coordinates: {
      type: [Number],
      required: true,
      validate: {
        validator: (c: number[]) =>
          Array.isArray(c) &&
          c.length === 2 &&
          c.every((n) => Number.isFinite(n)) &&
          c[0] >= -180 && c[0] <= 180 && // longitude
          c[1] >= -90 && c[1] <= 90, // latitude
        message: "location must be [longitude, latitude]",
      },
    },
  },
  { _id: false }
);

const VendorSchema = new Schema<IVendor>(
  {
    shopName: { type: String, required: true, trim: true, maxlength: 120 },
    ownerName: { type: String, required: true, trim: true, maxlength: 120 },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    phone: { type: String, required: true, trim: true, match: [/^\d{10}$/, "phone must be 10 digits"] },
    gstin: { type: String, set: optionalUpper },

    address: {
      line: { type: String, required: true, trim: true, maxlength: 300 },
      city: { type: String, required: true, trim: true, maxlength: 80 },
      state: { type: String, required: true, trim: true, maxlength: 80 },
      pincode: { type: String, required: true, trim: true, match: [/^\d{6}$/, "pin code must be 6 digits"] },
    },
    location: { type: PointSchema, required: true },

    categories: { type: [String], default: [] },
    deliveryRadiusKm: { type: Number, default: DEFAULT_DELIVERY_RADIUS_KM, min: 1, max: 200 },
    minOrderValue: { type: Number, default: 0, validate: isWholePaise },
    deliveryCharge: { type: Number, default: 0, validate: isWholePaise },

    upiId: { type: String, trim: true },
    // Bank details stay out of every query unless asked for with .select("+bank")
    bank: {
      type: new Schema(
        {
          name: { type: String, trim: true },
          account: { type: String, trim: true },
          ifsc: { type: String, trim: true, uppercase: true },
        },
        { _id: false }
      ),
      select: false,
    },

    status: { type: String, enum: VENDOR_STATUSES, default: "setup", required: true },
    emailVerifiedAt: { type: Date },
    liveAt: { type: Date },
    suspendedAt: { type: Date },
    suspendedReason: { type: String, trim: true, maxlength: 500 },

    ratingAvg: { type: Number, default: 0, min: 0, max: 5 },
    ratingCount: { type: Number, default: 0, min: 0 },
    reportCount: { type: Number, default: 0, min: 0 },
    code: { type: Number, min: 1 },
    reportHoldAt: { type: Date },
    reportsClearedAt: { type: Date },
  },
  { timestamps: true }
);

// One vendor per GSTIN; vendors without one are left out of the index
VendorSchema.index(
  { gstin: 1 },
  { unique: true, partialFilterExpression: { gstin: { $type: "string" } } }
);
// Each vendor code is used once (set by ensureVendorCode)
VendorSchema.index({ code: 1 }, { unique: true, partialFilterExpression: { code: { $type: "number" } } });
// Builders find vendors by distance from the project site (step 16)
VendorSchema.index({ location: "2dsphere" });
// Super-admin list and city fallback search
VendorSchema.index({ status: 1, "address.city": 1 });

// Safe model registration to prevent re-registration during redeployment
// Builders' marketplace searches are cached; any change here makes them stale (step 16)
bumpMarketplaceOnWrite(VendorSchema);

// freshModel: a server running since before a schema change picks up the new fields
const Vendor = freshModel<IVendor>("Vendor", VendorSchema);

export { Vendor };
