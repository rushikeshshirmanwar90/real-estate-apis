import { VENDOR_CATEGORIES } from "@/lib/services/vendorService";
import { freeQty, GST_RATES, MATERIAL_UNITS, roundQty, type MaterialUnit } from "@/lib/services/vendorStock";
import type { MasterItem } from "@/lib/services/materialsCatalogue";
import { cleanText } from "@/lib/services/vendorInput";

// Product rules for the vendor product API (Xsite-Vendor-Plan.md step 9).
// Products from the master list keep the catalogue's identity (name, category,
// brand, grade, size, unit) so builders can compare the same item across shops;
// the vendor sets price, GST, reorder level and photos. Custom products are fully
// the vendor's own. Stock is never set here: it changes through stock movements
// (opening stock on create, then the stock API in step 10).

export type ProductField =
  | "masterSku" | "name" | "category" | "subcategory" | "brand" | "grade" | "size" | "unit"
  | "price" | "price.amount" | "price.gstRate" | "reorderLevel" | "hsn" | "openingStock" | "stock"
  /** the request as a whole, e.g. nothing to change */
  | "body";

export type Parsed<T> = { ok: true; value: T } | { ok: false; field: ProductField; message: string };

const fail = (field: ProductField, message: string) => ({ ok: false as const, field, message });
const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

/** Fields a catalogue product takes from the master list and can't change */
export const CATALOGUE_FIELDS = ["name", "category", "subcategory", "brand", "grade", "size", "unit"] as const;
/** Never settable through the product API */
const STOCK_FIELDS = ["qtyOnHand", "qtyReserved", "status"] as const;

const toNumber = (v: unknown): number | null => {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};

export interface PriceInput {
  amount?: unknown;
  gstRate?: unknown;
  inclGst?: unknown;
}

/** price: { amount (whole paise, or null = not priced yet), gstRate, inclGst } */
const parsePrice = (raw: unknown): Parsed<{ amount?: number | null; gstRate?: number; inclGst?: boolean }> => {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return fail("price", "price must be an object like { amount, gstRate, inclGst }");
  }
  const p = raw as PriceInput;
  const out: { amount?: number | null; gstRate?: number; inclGst?: boolean } = {};
  if (has(p, "amount")) {
    if (p.amount === null || p.amount === "") out.amount = null;
    else {
      const n = toNumber(p.amount);
      if (n === null || !Number.isInteger(n) || n < 0) return fail("price.amount", "Price must be a whole number of paise (₹1 = 100), 0 or more");
      if (n > 100_000_000_00) return fail("price.amount", "That price is too high");
      out.amount = n;
    }
  }
  if (has(p, "gstRate")) {
    const n = toNumber(p.gstRate);
    if (n === null || !(GST_RATES as readonly number[]).includes(n)) {
      return fail("price.gstRate", `GST rate must be one of ${GST_RATES.join(", ")}%`);
    }
    out.gstRate = n;
  }
  if (has(p, "inclGst")) out.inclGst = p.inclGst === true || p.inclGst === "true";
  return { ok: true, value: out };
};

const parseReorderLevel = (raw: unknown): Parsed<number> => {
  const n = toNumber(raw);
  if (n === null || n < 0 || n > 1_000_000) return fail("reorderLevel", "Low-stock level must be 0 or more");
  return { ok: true, value: roundQty(n) };
};

const parseHsn = (raw: unknown): Parsed<string | undefined> => {
  const s = typeof raw === "string" ? raw.replace(/\s/g, "") : raw === null || raw === undefined ? "" : String(raw);
  if (s === "") return { ok: true, value: undefined };
  if (!/^\d{4,8}$/.test(s)) return fail("hsn", "HSN must be 4 to 8 digits");
  return { ok: true, value: s };
};

const parseOpeningStock = (raw: unknown): Parsed<number> => {
  if (raw === undefined || raw === null || raw === "") return { ok: true, value: 0 };
  const n = toNumber(raw);
  if (n === null || n < 0 || n > 10_000_000) return fail("openingStock", "Opening stock must be 0 or more");
  return { ok: true, value: roundQty(n) };
};

const refuseStockFields = (body: Record<string, unknown>): Parsed<null> => {
  const sent = STOCK_FIELDS.find((f) => has(body, f));
  return sent
    ? fail("stock", "Stock can't be set here. Use stock in / adjust, which keeps the stock history.")
    : { ok: true, value: null };
};

export interface NewProduct {
  masterSku?: string;
  name: string;
  category: string;
  subcategory?: string;
  brand?: string;
  grade?: string;
  size?: string;
  unit: MaterialUnit;
  price: { amount: number | null; gstRate: number; inclGst: boolean; asOf?: Date };
  reorderLevel: number;
  hsn?: string;
  searchTokens: string[];
  openingStock: number;
}

/** A product from the master list: identity from the catalogue, the rest from the vendor. */
export const newFromCatalogue = (item: MasterItem, body: Record<string, unknown> = {}): Parsed<NewProduct> => {
  const stock = refuseStockFields(body);
  if (!stock.ok) return stock;
  const changed = CATALOGUE_FIELDS.find((f) => has(body, f) && body[f] !== (item as unknown as Record<string, unknown>)[f]);
  if (changed) return fail(changed, `${changed} comes from the Xsite catalogue and can't be changed. Add a custom product instead.`);

  const price = has(body, "price") ? parsePrice(body.price) : { ok: true as const, value: {} as { amount?: number | null; gstRate?: number; inclGst?: boolean } };
  if (!price.ok) return price;
  const reorder = has(body, "reorderLevel") ? parseReorderLevel(body.reorderLevel) : { ok: true as const, value: item.reorderLevel };
  if (!reorder.ok) return reorder;
  const opening = parseOpeningStock(body.openingStock);
  if (!opening.ok) return opening;

  const amount = price.value.amount ?? null;
  return {
    ok: true,
    value: {
      masterSku: item.masterSku,
      name: item.name,
      category: item.category,
      subcategory: item.subcategory || undefined,
      brand: item.brand || undefined,
      grade: item.grade || undefined,
      size: item.size || undefined,
      unit: item.unit,
      price: {
        amount,
        gstRate: price.value.gstRate ?? item.gstRate,
        inclGst: price.value.inclGst ?? false,
        ...(amount !== null ? { asOf: new Date() } : {}),
      },
      reorderLevel: reorder.value,
      hsn: item.hsn || undefined,
      searchTokens: item.searchTokens,
      openingStock: opening.value,
    },
  };
};

/** A vendor's own product, not in the master list. */
export const newCustomProduct = (body: Record<string, unknown>): Parsed<NewProduct> => {
  const stock = refuseStockFields(body);
  if (!stock.ok) return stock;

  const name = cleanText(body.name, 160);
  if (name.length < 2) return fail("name", "Enter the product name");
  const category = typeof body.category === "string" ? body.category : "";
  if (!(VENDOR_CATEGORIES as readonly string[]).includes(category)) return fail("category", "Choose one of the product categories");
  const unit = typeof body.unit === "string" ? body.unit : "";
  if (!(MATERIAL_UNITS as readonly string[]).includes(unit)) return fail("unit", `Unit must be one of: ${MATERIAL_UNITS.join(", ")}`);

  const price = has(body, "price") ? parsePrice(body.price) : { ok: true as const, value: {} as { amount?: number | null; gstRate?: number; inclGst?: boolean } };
  if (!price.ok) return price;
  const reorder = has(body, "reorderLevel") ? parseReorderLevel(body.reorderLevel) : { ok: true as const, value: 0 };
  if (!reorder.ok) return reorder;
  const hsn = parseHsn(body.hsn);
  if (!hsn.ok) return hsn;
  const opening = parseOpeningStock(body.openingStock);
  if (!opening.ok) return opening;

  const amount = price.value.amount ?? null;
  return {
    ok: true,
    value: {
      name,
      category,
      subcategory: cleanText(body.subcategory, 80) || undefined,
      brand: cleanText(body.brand, 80) || undefined,
      grade: cleanText(body.grade, 80) || undefined,
      size: cleanText(body.size, 80) || undefined,
      unit: unit as MaterialUnit,
      price: {
        amount,
        gstRate: price.value.gstRate ?? 18,
        inclGst: price.value.inclGst ?? false,
        ...(amount !== null ? { asOf: new Date() } : {}),
      },
      reorderLevel: reorder.value,
      hsn: hsn.value,
      searchTokens: [],
      openingStock: opening.value,
    },
  };
};

export interface ProductChanges {
  set: Record<string, unknown>;
  unset: string[];
}

/**
 * An edit to an existing product (PATCH). Catalogue products may change price,
 * GST, reorder level and HSN; custom products may also change their details.
 * The unit can't change while there is stock, or the quantities would mean
 * something else.
 */
export const productChanges = (
  current: { masterSku?: string | null; qtyOnHand: number; qtyReserved: number; unit: string; get?: (path: string) => unknown },
  body: Record<string, unknown>
): Parsed<ProductChanges> => {
  const stock = refuseStockFields(body);
  if (!stock.ok) return stock;
  if (has(body, "masterSku")) return fail("masterSku", "A product's catalogue link can't be changed");

  const set: Record<string, unknown> = {};
  const unset: string[] = [];
  const fromCatalogue = !!current.masterSku;

  for (const f of CATALOGUE_FIELDS) {
    if (!has(body, f)) continue;
    const now = typeof current.get === "function" ? current.get(f) : (current as unknown as Record<string, unknown>)[f];
    if (fromCatalogue) {
      // Sending the same value back (an app saving the whole form) is fine
      if ((body[f] ?? undefined) === (now ?? undefined)) continue;
      return fail(f, `${f} comes from the Xsite catalogue and can't be changed`);
    }
    if (f === "name") {
      const name = cleanText(body.name, 160);
      if (name.length < 2) return fail("name", "Enter the product name");
      set.name = name;
    } else if (f === "category") {
      if (!(VENDOR_CATEGORIES as readonly string[]).includes(String(body.category))) return fail("category", "Choose one of the product categories");
      set.category = body.category;
    } else if (f === "unit") {
      if (!(MATERIAL_UNITS as readonly string[]).includes(String(body.unit))) return fail("unit", `Unit must be one of: ${MATERIAL_UNITS.join(", ")}`);
      if (body.unit !== current.unit && (current.qtyOnHand > 0 || current.qtyReserved > 0)) {
        return fail("unit", "The unit can't change while the product has stock. Bring stock to zero first.");
      }
      set.unit = body.unit;
    } else {
      const value = cleanText(body[f], 80);
      if (value) set[f] = value;
      else unset.push(f);
    }
  }

  if (has(body, "price")) {
    const price = parsePrice(body.price);
    if (!price.ok) return price;
    if (price.value.amount !== undefined) {
      set["price.amount"] = price.value.amount;
      set["price.asOf"] = new Date();
    }
    if (price.value.gstRate !== undefined) set["price.gstRate"] = price.value.gstRate;
    if (price.value.inclGst !== undefined) set["price.inclGst"] = price.value.inclGst;
  }
  if (has(body, "reorderLevel")) {
    const reorder = parseReorderLevel(body.reorderLevel);
    if (!reorder.ok) return reorder;
    set.reorderLevel = reorder.value;
  }
  if (has(body, "hsn")) {
    const hsn = parseHsn(body.hsn);
    if (!hsn.ok) return hsn;
    if (hsn.value) set.hsn = hsn.value;
    else unset.push("hsn");
  }

  if (Object.keys(set).length === 0 && unset.length === 0) return fail("body", "Nothing to update");
  return { ok: true, value: { set, unset } };
};

/** Price to the builder per unit including GST, in paise (null when not priced) */
export const priceWithGst = (price?: { amount?: number | null; gstRate?: number; inclGst?: boolean }) => {
  if (!price || price.amount === null || price.amount === undefined) return null;
  return price.inclGst ? price.amount : Math.round(price.amount * (1 + (price.gstRate ?? 0) / 100));
};

/** The stored product fields toProductRow reads (a lean document or toObject()) */
export interface ProductSource {
  _id: unknown;
  masterSku?: string | null;
  name: string;
  category: string;
  subcategory?: string | null;
  brand?: string | null;
  grade?: string | null;
  size?: string | null;
  unit: string;
  price?: { amount?: number | null; gstRate?: number; inclGst?: boolean; asOf?: Date | string | null };
  qtyOnHand?: number;
  qtyReserved?: number;
  reorderLevel?: number;
  status?: string;
  images?: { url: string; publicId?: string | null }[];
  hsn?: string | null;
  isActive?: boolean;
  updatedAt?: Date | string | null;
}

/** What the API returns for a product */
export const toProductRow = (p: ProductSource) => ({
  _id: String(p._id),
  masterSku: p.masterSku ?? null,
  fromCatalogue: !!p.masterSku,
  name: p.name,
  category: p.category,
  subcategory: p.subcategory ?? null,
  brand: p.brand ?? null,
  grade: p.grade ?? null,
  size: p.size ?? null,
  unit: p.unit,
  price: {
    amount: p.price?.amount ?? null,
    gstRate: p.price?.gstRate ?? 18,
    inclGst: !!p.price?.inclGst,
    asOf: p.price?.asOf ?? null,
  },
  priceWithGst: priceWithGst(p.price),
  qtyOnHand: p.qtyOnHand ?? 0,
  qtyReserved: p.qtyReserved ?? 0,
  freeQty: freeQty(p),
  reorderLevel: p.reorderLevel ?? 0,
  status: p.status,
  images: (p.images ?? []).map((i) => ({ url: i.url, publicId: i.publicId ?? null })),
  hsn: p.hsn ?? null,
  isActive: p.isActive !== false,
  updatedAt: p.updatedAt ?? null,
});
