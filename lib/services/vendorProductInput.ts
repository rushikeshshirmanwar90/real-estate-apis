import { NextResponse } from "next/server";
import { GST_RATES, PRODUCT_UNITS, type ProductUnit } from "@/lib/models/Xsite/VendorProduct";
import { cleanText } from "@/lib/services/vendorInput";
import { VENDOR_CATEGORIES } from "@/lib/services/vendorService";
import { roundQty } from "@/lib/services/vendorStock";

// Checks for product details sent by a vendor (POST /api/vendor/products and
// PATCH /api/vendor/products/[id]); the CSV import (step 11) reuses them.
// Every error names its field, so the app can show it under the right input.

export type ProductField =
  | "masterSku"
  | "name"
  | "category"
  | "subcategory"
  | "brand"
  | "grade"
  | "size"
  | "hsn"
  | "unit"
  | "specs"
  | "price.amount"
  | "price.gstRate"
  | "price.inclGst"
  | "purchasePrice"
  | "qtyOnHand"
  | "reorderLevel"
  | "searchTokens";

export interface ProductDetails {
  masterSku?: string;
  name: string;
  category: string;
  subcategory?: string | null;
  brand?: string | null;
  grade?: string | null;
  size?: string | null;
  hsn?: string | null;
  unit: ProductUnit;
  specs: Record<string, string>;
  price: { amount?: number | null; gstRate?: number; inclGst?: boolean; asOf?: Date };
  /** the shop's own cost per unit; null removes it */
  purchasePrice?: { amount: number; asOf: Date } | null;
  reorderLevel: number;
  searchTokens: string[];
}

export type ProductParse<T> = { ok: true; value: T } | { ok: false; field: ProductField; message: string };

/** Largest quantity accepted, to catch typing slips (1 crore units) */
export const MAX_QTY = 10_000_000;
const MAX_PRICE_PAISE = 100_000_000_00; // ₹10 crore per unit
const MAX_SPECS = 20;
const MAX_TOKENS = 30;

/** Other spellings vendors and the old app screens use for the same units */
const UNIT_ALIASES: Record<string, ProductUnit> = {
  kgs: "kg", kilogram: "kg", kilograms: "kg", kilo: "kg",
  bag: "bags",
  piece: "pieces", pcs: "pieces", pc: "pieces", nos: "pieces", no: "pieces", numbers: "pieces", units: "pieces", unit: "pieces",
  cft: "cubic feet", "cu ft": "cubic feet", "cubic foot": "cubic feet",
  cum: "cubic meter", m3: "cubic meter", "cu m": "cubic meter", "cubic metre": "cubic meter", "cubic meters": "cubic meter", "cubic metres": "cubic meter",
  liter: "liters", litre: "liters", litres: "liters", l: "liters", ltr: "liters", ltrs: "liters",
  box: "boxes",
  "sq ft": "sqft", "sq.ft": "sqft", "sq. ft": "sqft", sft: "sqft", "square feet": "sqft",
  metre: "meter", metres: "meter", meters: "meter", m: "meter", mtr: "meter", rmt: "meter", "running meter": "meter",
  sheet: "sheets",
  ton: "tons", tonne: "tons", tonnes: "tons", mt: "tons",
};

export const normalizeUnit = (value: unknown): ProductUnit | null => {
  if (typeof value !== "string") return null;
  const key = value.trim().toLowerCase().replace(/\s+/g, " ");
  if ((PRODUCT_UNITS as readonly string[]).includes(key)) return key as ProductUnit;
  return UNIT_ALIASES[key] ?? null;
};

export const toNumber = (value: unknown): number | null => {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value.trim()) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};

/** A stock quantity: a number from 0 to MAX_QTY, kept to 3 decimals */
export const parseQty = (value: unknown): number | null => {
  const n = toNumber(value);
  if (n === null || n < 0 || n > MAX_QTY) return null;
  return roundQty(n);
};

const fail = (field: ProductField, message: string) => ({ ok: false as const, field, message });

const has = (body: object, key: string) => Object.prototype.hasOwnProperty.call(body, key);

/** What the app gets for a product. Money stays in paise; qtyFree is what builders can still order. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- lean documents
export const toProductJson = (p: any) => ({
  _id: String(p._id),
  masterSku: p.masterSku ?? null,
  name: p.name,
  category: p.category,
  subcategory: p.subcategory ?? null,
  brand: p.brand ?? null,
  grade: p.grade ?? null,
  size: p.size ?? null,
  hsn: p.hsn ?? null,
  unit: p.unit,
  specs: p.specs ?? {},
  price: {
    amount: typeof p.price?.amount === "number" ? p.price.amount : null,
    gstRate: p.price?.gstRate ?? 18,
    inclGst: !!p.price?.inclGst,
    asOf: p.price?.asOf ?? null,
  },
  // The shop's own cost: this JSON only ever goes to the shop itself
  purchasePrice: {
    amount: typeof p.purchasePrice?.amount === "number" ? p.purchasePrice.amount : null,
    asOf: p.purchasePrice?.asOf ?? null,
  },
  qtyOnHand: p.qtyOnHand ?? 0,
  qtyReserved: p.qtyReserved ?? 0,
  qtyFree: roundQty((p.qtyOnHand ?? 0) - (p.qtyReserved ?? 0)),
  reorderLevel: p.reorderLevel ?? 0,
  status: p.status,
  images: (p.images ?? []).map((i: { url: string; publicId?: string }) => ({ url: i.url, publicId: i.publicId ?? null })),
  searchTokens: p.searchTokens ?? [],
  isActive: p.isActive !== false,
  updatedAt: p.updatedAt ?? null,
});

/** A price in whole paise (0 up to ₹10 crore), or null when it isn't one */
export const parsePaise = (value: unknown): number | null => {
  const n = toNumber(value);
  return n !== null && Number.isInteger(n) && n >= 0 && n <= MAX_PRICE_PAISE ? n : null;
};

/** 400 response that also says which field is wrong */
export const productFieldError = (field: ProductField, message: string, status = 400) =>
  NextResponse.json({ success: false, message, field }, { status });

/** Words a builder may search with: lowercase, de-duplicated, at most MAX_TOKENS */
export const parseSearchTokens = (value: unknown): string[] | null => {
  const raw = typeof value === "string" ? value.split(/[\s,]+/) : Array.isArray(value) ? value : null;
  if (!raw) return null;
  const tokens = raw
    .filter((t): t is string => typeof t === "string")
    .map((t) => cleanText(t, 40).toLowerCase())
    .filter(Boolean);
  return Array.from(new Set(tokens)).slice(0, MAX_TOKENS);
};

const parseSpecs = (value: unknown): Record<string, string> | null => {
  if (value === null || value === undefined) return {};
  if (typeof value !== "object" || Array.isArray(value)) return null;
  const specs: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(value as Record<string, unknown>)) {
    const key = cleanText(rawKey, 40).replace(/\./g, " ");
    const val = typeof rawValue === "number" ? String(rawValue) : cleanText(rawValue, 120);
    if (key && val) specs[key] = val;
    if (Object.keys(specs).length > MAX_SPECS) return null;
  }
  return specs;
};

/** Optional short text: undefined = not sent; null = clear it (edits) */
const optionalText = (body: Record<string, unknown>, key: string, max: number) => {
  if (!has(body, key)) return undefined;
  const text = cleanText(body[key], max);
  return text || null;
};

/**
 * Checks product details. With `partial`, only the keys present are checked and
 * returned (for edits); otherwise name, category and unit are required (create).
 */
export function parseProductDetails(
  body: Record<string, unknown>,
  options: { partial: true }
): ProductParse<Partial<ProductDetails>>;
export function parseProductDetails(body: Record<string, unknown>, options?: { partial?: false }): ProductParse<ProductDetails>;
export function parseProductDetails(
  body: Record<string, unknown>,
  options: { partial?: boolean } = {}
): ProductParse<Partial<ProductDetails>> {
  const partial = !!options.partial;
  const out: Partial<ProductDetails> = {};
  const wants = (key: string) => !partial || has(body, key);

  if (!partial && has(body, "masterSku") && body.masterSku !== null && body.masterSku !== "") {
    const sku = cleanText(body.masterSku, 80).toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9-]*$/.test(sku)) return fail("masterSku", "Master item code isn't valid.");
    out.masterSku = sku;
  }

  if (wants("name")) {
    const name = cleanText(body.name, 200);
    if (name.length < 2) return fail("name", "Enter the product name.");
    out.name = name;
  }

  if (wants("category")) {
    const category = cleanText(body.category, 60);
    if (!(VENDOR_CATEGORIES as readonly string[]).includes(category)) {
      return fail("category", "Choose one of the listed categories.");
    }
    out.category = category;
  }

  for (const key of ["subcategory", "brand", "grade", "size"] as const) {
    const text = optionalText(body, key, 80);
    if (text !== undefined) out[key] = partial ? text : text ?? undefined;
  }

  const hsn = optionalText(body, "hsn", 10);
  if (hsn) {
    if (!/^\d{4,8}$/.test(hsn)) return fail("hsn", "HSN code must be 4 to 8 digits.");
    out.hsn = hsn;
  } else if (hsn === null && partial) {
    out.hsn = null;
  }

  if (wants("unit")) {
    const unit = normalizeUnit(body.unit);
    if (!unit) return fail("unit", `Unit must be one of: ${PRODUCT_UNITS.join(", ")}.`);
    out.unit = unit;
  }

  if (wants("specs")) {
    const specs = parseSpecs(body.specs);
    if (!specs) return fail("specs", `Specs must be up to ${MAX_SPECS} name and value pairs.`);
    out.specs = specs;
  }

  if (wants("price")) {
    const price = (body.price ?? {}) as Record<string, unknown>;
    if (typeof price !== "object" || Array.isArray(price)) return fail("price.amount", "Price isn't valid.");
    const next: ProductDetails["price"] = {};

    if (has(price, "amount")) {
      if (price.amount === null || price.amount === "") {
        next.amount = null;
      } else {
        const amount = toNumber(price.amount);
        if (amount === null || !Number.isInteger(amount) || amount < 0 || amount > MAX_PRICE_PAISE) {
          return fail("price.amount", "Price must be a whole number of paise, 0 or more.");
        }
        next.amount = amount;
      }
      next.asOf = new Date();
    }
    if (has(price, "gstRate")) {
      const rate = toNumber(price.gstRate);
      if (rate === null || !(GST_RATES as readonly number[]).includes(rate)) {
        return fail("price.gstRate", `GST rate must be one of: ${GST_RATES.join(", ")}%.`);
      }
      next.gstRate = rate;
    }
    if (has(price, "inclGst")) {
      if (typeof price.inclGst !== "boolean") return fail("price.inclGst", "Say whether the price includes GST.");
      next.inclGst = price.inclGst;
    }
    if (partial && Object.keys(next).length === 0) return fail("price.amount", "Nothing to change in the price.");
    out.price = next;
  }

  if (has(body, "purchasePrice")) {
    if (body.purchasePrice === null || body.purchasePrice === "") {
      if (partial) out.purchasePrice = null;
    } else {
      const cost = parsePaise(body.purchasePrice);
      if (cost === null) return fail("purchasePrice", "Purchase price must be a whole number of paise, 0 or more.");
      out.purchasePrice = { amount: cost, asOf: new Date() };
    }
  }

  if (wants("reorderLevel")) {
    const level = body.reorderLevel === undefined || body.reorderLevel === "" ? 0 : parseQty(body.reorderLevel);
    if (level === null) return fail("reorderLevel", "Reorder level must be a number, 0 or more.");
    out.reorderLevel = level;
  }

  if (wants("searchTokens")) {
    const tokens = body.searchTokens === undefined || body.searchTokens === null ? [] : parseSearchTokens(body.searchTokens);
    if (!tokens) return fail("searchTokens", "Search words must be a list of words.");
    out.searchTokens = tokens;
  }

  return { ok: true, value: out };
}
