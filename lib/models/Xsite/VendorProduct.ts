import { Document, Model, Schema, Types } from "mongoose";
import { bumpMarketplaceOnWrite } from "@/lib/services/marketplaceCache";
import { freshModel } from "@/lib/models/freshModel";

// One item a vendor sells, with its stock (Xsite-Vendor-Plan.md, step 8).
//
// Stock: qtyOnHand is what is physically in the shop; qtyReserved is held for
// orders that are placed but not yet dispatched (step 17). What a builder can
// still order is qtyOnHand - qtyReserved. Every change to either number goes
// through lib/services/vendorStock.ts, which also writes a StockMovement and keeps
// `status` in step, so never $set them directly.
//
// Money is whole paise (₹1 = 100), like the Vendor model.

/** Same units as the app's material form (xsite components/details/materialform/constants.ts),
 *  so a received order merges into the project's Material Available list (step 19). */
export const PRODUCT_UNITS = [
  "kg",
  "bags",
  "pieces",
  "brass",
  "cubic feet",
  "cubic meter",
  "liters",
  "boxes",
  "sqft",
  "meter",
  "sheets",
  "tons",
] as const;
export type ProductUnit = (typeof PRODUCT_UNITS)[number];

/** GST slabs in use for goods (including the 2025 rates 40% and the older 12% / 28%) */
export const GST_RATES = [0, 0.25, 3, 5, 12, 18, 28, 40] as const;

export type StockStatus = "available" | "low" | "out";
export const STOCK_STATUSES: StockStatus[] = ["available", "low", "out"];

export const MAX_PRODUCT_IMAGES = 5;

export interface IVendorProduct extends Document {
  vendorId: Types.ObjectId;
  /** Key from data/materials-master.csv; missing for the vendor's own custom items */
  masterSku?: string;
  name: string;
  category: string;
  subcategory?: string;
  brand?: string;
  grade?: string;
  size?: string;
  hsn?: string;
  unit: ProductUnit;
  specs: Record<string, string>;
  price: {
    /** paise per unit; missing = no price yet (can't be ordered until set) */
    amount?: number;
    gstRate: number;
    /** true when amount already includes GST */
    inclGst: boolean;
    asOf?: Date;
  };
  /**
   * What the shop pays its supplier per unit, in paise (its last stock-in). Only
   * the shop sees it, to know its margin; builders only ever see `price`.
   */
  purchasePrice?: { amount?: number; asOf?: Date };
  qtyOnHand: number;
  qtyReserved: number;
  reorderLevel: number;
  status: StockStatus;
  images: { url: string; publicId?: string }[];
  /** Extra words builders search with, e.g. saria, reti, gitti */
  searchTokens: string[];
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * out:       nothing left to sell (on hand minus reserved is 0 or less)
 * low:       at or below the vendor's reorder level
 * available: otherwise
 */
export const computeStatus = (p: { qtyOnHand?: number; qtyReserved?: number; reorderLevel?: number }): StockStatus => {
  const free = (p.qtyOnHand ?? 0) - (p.qtyReserved ?? 0);
  if (free <= 0) return "out";
  if (free <= (p.reorderLevel ?? 0)) return "low";
  return "available";
};

const isWholePaise = {
  validator: (v: number | undefined | null) => v === undefined || v === null || (Number.isInteger(v) && v >= 0),
  message: "{PATH} must be a whole number of paise, 0 or more",
};

const quantity = { type: Number, default: 0, min: 0 };

const VendorProductSchema = new Schema<IVendorProduct>(
  {
    vendorId: { type: Schema.Types.ObjectId, ref: "Vendor", required: true },
    masterSku: { type: String, trim: true, uppercase: true, maxlength: 80 },
    name: { type: String, required: true, trim: true, maxlength: 200 },
    category: { type: String, required: true, trim: true, maxlength: 60 },
    subcategory: { type: String, trim: true, maxlength: 80 },
    brand: { type: String, trim: true, maxlength: 80 },
    grade: { type: String, trim: true, maxlength: 80 },
    size: { type: String, trim: true, maxlength: 80 },
    hsn: { type: String, trim: true, maxlength: 10 },
    unit: { type: String, required: true, enum: PRODUCT_UNITS },
    specs: { type: Schema.Types.Mixed, default: {} },

    price: {
      amount: { type: Number, validate: isWholePaise },
      gstRate: { type: Number, enum: GST_RATES, default: 18 },
      inclGst: { type: Boolean, default: false },
      asOf: { type: Date },
    },
    purchasePrice: {
      amount: { type: Number, validate: isWholePaise },
      asOf: { type: Date },
    },

    qtyOnHand: quantity,
    qtyReserved: quantity,
    reorderLevel: quantity,
    status: { type: String, enum: STOCK_STATUSES, default: "out" },

    images: {
      type: [new Schema({ url: { type: String, required: true }, publicId: String }, { _id: false })],
      default: [],
      validate: {
        validator: (v: unknown[]) => v.length <= MAX_PRODUCT_IMAGES,
        message: `A product can have at most ${MAX_PRODUCT_IMAGES} photos`,
      },
    },
    searchTokens: { type: [String], default: [] },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true, minimize: false }
);

// Status is always worked out on the server, never sent by the app
VendorProductSchema.pre("validate", function () {
  this.status = computeStatus(this);
});

// The vendor's Stock tab: one category at a time
VendorProductSchema.index({ vendorId: 1, category: 1 });
// One row per master item per vendor (CSV import upserts on this). Custom items
// have no masterSku and are left out of the index.
VendorProductSchema.index(
  { vendorId: 1, masterSku: 1 },
  { unique: true, partialFilterExpression: { masterSku: { $type: "string" } } }
);
// Builder search across nearby vendors (step 16)
VendorProductSchema.index(
  { name: "text", brand: "text", grade: "text", searchTokens: "text" },
  { weights: { name: 5, searchTokens: 3, brand: 2, grade: 2 }, name: "product_text" }
);

// Builders' marketplace searches are cached; any change here makes them stale (step 16)
bumpMarketplaceOnWrite(VendorProductSchema);

// freshModel: a dev server that loaded the model before purchasePrice existed would drop it
const VendorProduct: Model<IVendorProduct> = freshModel<IVendorProduct>("VendorProduct", VendorProductSchema);

export { VendorProduct };
