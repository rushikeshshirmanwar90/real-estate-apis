import { Document, Model, model, models, Schema, Types } from "mongoose";
import { VENDOR_CATEGORIES } from "@/lib/services/vendorService";
import { GST_RATES, MATERIAL_UNITS, type MaterialUnit } from "@/lib/services/vendorStock";

// A catalogue product added by a shop (decision 12 Dec 2026): when a vendor adds a
// product that isn't in the Xsite master list (data/materials-master.csv), it is
// added here and every shop can then find it in "Add from catalogue". The master
// list stays the CSV shipped with the code; lib/services/catalogue.ts merges both
// (cached in Redis so every server sees new items at once).
//
// normalizedKey identifies the product regardless of word order, case and spacing,
// so a second shop typing the same product links to this item instead of adding
// a duplicate. The super-admin can correct or hide items.

export interface ICatalogueItem extends Document {
  masterSku: string;
  normalizedKey: string;
  name: string;
  category: string;
  subcategory: string;
  brand?: string;
  grade?: string;
  size?: string;
  unit: MaterialUnit;
  gstRate: number;
  hsn?: string;
  searchTokens: string[];
  status: "active" | "hidden";
  createdByVendorId: Types.ObjectId;
  createdByLoginUserId?: string;
  createdAt: Date;
  updatedAt: Date;
}

const CatalogueItemSchema = new Schema<ICatalogueItem>(
  {
    masterSku: { type: String, required: true, unique: true, uppercase: true, trim: true },
    normalizedKey: { type: String, required: true, unique: true },
    name: { type: String, required: true, trim: true, maxlength: 160 },
    category: { type: String, required: true, enum: VENDOR_CATEGORIES as unknown as string[] },
    subcategory: { type: String, required: true, trim: true, maxlength: 80 },
    brand: { type: String, trim: true, maxlength: 80 },
    grade: { type: String, trim: true, maxlength: 80 },
    size: { type: String, trim: true, maxlength: 80 },
    unit: { type: String, required: true, enum: MATERIAL_UNITS as unknown as string[] },
    gstRate: { type: Number, enum: GST_RATES as unknown as number[], default: 18 },
    hsn: { type: String, trim: true, match: [/^\d{4,8}$/, "HSN must be 4 to 8 digits"] },
    searchTokens: { type: [String], default: [] },
    status: { type: String, enum: ["active", "hidden"], default: "active" },
    createdByVendorId: { type: Schema.Types.ObjectId, ref: "Vendor", required: true },
    createdByLoginUserId: { type: String },
  },
  { timestamps: true }
);

// Super-admin list: newest first, by status
CatalogueItemSchema.index({ status: 1, createdAt: -1 });

// Safe model registration to prevent re-registration during redeployment
let CatalogueItem: Model<ICatalogueItem>;
try {
  CatalogueItem = (models.CatalogueItem as Model<ICatalogueItem>) || model<ICatalogueItem>("CatalogueItem", CatalogueItemSchema);
} catch {
  CatalogueItem = model<ICatalogueItem>("CatalogueItem", CatalogueItemSchema);
}

export { CatalogueItem };
