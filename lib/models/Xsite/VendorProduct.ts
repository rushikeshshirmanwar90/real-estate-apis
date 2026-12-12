import { Document, Model, model, models, Schema, Types } from "mongoose";
import { VENDOR_CATEGORIES } from "@/lib/services/vendorService";
import {
  computeStatus,
  GST_RATES,
  MATERIAL_UNITS,
  STOCK_STATUSES,
  type MaterialUnit,
  type StockStatus,
} from "@/lib/services/vendorStock";

// A product a vendor sells, with its price and stock (Xsite-Vendor-Plan.md step 8).
// Products added from the master list (data/materials-master.csv) keep its masterSku,
// so builders can compare the same item across shops (step 16). New vendors start
// with no products; each one added starts at zero stock (decision 11 Dec 2026).
//
// Stock is only changed through StockMovement entries (steps 10 and 17), never by
// editing qtyOnHand directly. `status` is always worked out here, never sent by the app.
// Money is whole paise.

export interface IVendorProduct extends Document {
  vendorId: Types.ObjectId;
  /** Master-list id; absent for the vendor's own custom products */
  masterSku?: string;
  name: string;
  category: string;
  subcategory?: string;
  brand?: string;
  grade?: string;
  size?: string;
  unit: MaterialUnit;
  specs: Record<string, unknown>;
  price: {
    /** paise per unit; null until the vendor sets a price (can't be ordered yet) */
    amount: number | null;
    gstRate: number;
    /** true when `amount` already includes GST */
    inclGst: boolean;
    asOf?: Date;
  };
  qtyOnHand: number;
  qtyReserved: number;
  reorderLevel: number;
  status: StockStatus;
  images: { url: string; publicId?: string }[];
  searchTokens: string[];
  hsn?: string;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const nonNegative = { validator: (v: number) => Number.isFinite(v) && v >= 0, message: "{PATH} can't be negative" };

const ImageSchema = new Schema(
  { url: { type: String, required: true }, publicId: { type: String } },
  { _id: false }
);

const VendorProductSchema = new Schema<IVendorProduct>(
  {
    vendorId: { type: Schema.Types.ObjectId, ref: "Vendor", required: true },
    masterSku: { type: String, trim: true, uppercase: true },
    name: { type: String, required: true, trim: true, maxlength: 160 },
    category: { type: String, required: true, enum: VENDOR_CATEGORIES as unknown as string[] },
    subcategory: { type: String, trim: true, maxlength: 80 },
    brand: { type: String, trim: true, maxlength: 80 },
    grade: { type: String, trim: true, maxlength: 80 },
    size: { type: String, trim: true, maxlength: 80 },
    unit: { type: String, required: true, enum: MATERIAL_UNITS as unknown as string[] },
    specs: { type: Schema.Types.Mixed, default: {} },
    price: {
      amount: {
        type: Number,
        default: null,
        validate: {
          validator: (v: number | null) => v === null || (Number.isInteger(v) && v >= 0),
          message: "price must be a whole number of paise, 0 or more",
        },
      },
      gstRate: { type: Number, enum: GST_RATES as unknown as number[], default: 18 },
      inclGst: { type: Boolean, default: false },
      asOf: { type: Date },
    },
    qtyOnHand: { type: Number, default: 0, validate: nonNegative },
    qtyReserved: { type: Number, default: 0, validate: nonNegative },
    reorderLevel: { type: Number, default: 0, validate: nonNegative },
    status: { type: String, enum: STOCK_STATUSES, default: "out" },
    images: { type: [ImageSchema], default: [] },
    searchTokens: { type: [String], default: [] },
    hsn: { type: String, trim: true, match: [/^\d{4,8}$/, "HSN must be 4 to 8 digits"] },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

// Reserved stock can never exceed what is on hand
VendorProductSchema.path("qtyReserved").validate(function (this: IVendorProduct, v: number) {
  return v <= (this.qtyOnHand ?? 0);
}, "Reserved quantity can't be more than the stock on hand");

// The server always decides In stock / Low / Out (updates through $inc recompute it in the service)
VendorProductSchema.pre("validate", function (next) {
  this.status = computeStatus(this);
  next();
});

// A vendor's products by category (Stock tab grid)
VendorProductSchema.index({ vendorId: 1, category: 1 });
// One product per master item per vendor; custom products have no masterSku
VendorProductSchema.index(
  { vendorId: 1, masterSku: 1 },
  { unique: true, partialFilterExpression: { masterSku: { $type: "string" } } }
);
// Low-stock and out-of-stock lists (vendor Home, step 13)
VendorProductSchema.index({ vendorId: 1, status: 1 });
// Search: "12 mm TMT", "saria", "OPC 53", brand names
VendorProductSchema.index(
  { name: "text", brand: "text", grade: "text", searchTokens: "text" },
  { weights: { name: 10, brand: 5, grade: 3, searchTokens: 2 }, name: "vendor_product_search" }
);

// Safe model registration to prevent re-registration during redeployment
let VendorProduct: Model<IVendorProduct>;
try {
  VendorProduct = (models.VendorProduct as Model<IVendorProduct>) || model<IVendorProduct>("VendorProduct", VendorProductSchema);
} catch {
  VendorProduct = model<IVendorProduct>("VendorProduct", VendorProductSchema);
}

export { VendorProduct };
