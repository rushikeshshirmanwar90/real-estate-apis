import { Types } from "mongoose";
import connect from "@/lib/db";
import { StockMovement } from "@/lib/models/Xsite/StockMovement";
import { VendorProduct } from "@/lib/models/Xsite/VendorProduct";
import { findCatalogueItem, linkCustomProduct, matchCustomProduct, type CatalogueEntry } from "@/lib/services/catalogue";
import { newCustomProduct, newFromCatalogue } from "@/lib/services/vendorProducts";
import { VENDOR_CATEGORIES } from "@/lib/services/vendorService";
import { GST_RATES, MATERIAL_UNITS, roundQty, type MaterialUnit } from "@/lib/services/vendorStock";
import { applyStockChange } from "@/lib/services/vendorStockService";
import { parseCsvRows } from "@/lib/utils/csv";
import { withOptionalTransaction } from "@/lib/utils/transaction-helper";

// Spreadsheet import of a vendor's products (Xsite-Vendor-Plan.md step 11).
//
// Columns (header names are matched loosely, e.g. "Stock" = qtyOnHand):
//   masterSku, name, category, subcategory, brand, grade, size, unit,
//   price (rupees), gstRate, qtyOnHand (stock now), reorderLevel, hsn
//
// A row with a masterSku is that catalogue product; a row without one is matched
// like a typed product (same words in any order, same category and unit) or added
// to the catalogue for every shop. Each row adds the product to the shop or updates
// it (upsert by catalogue product). qtyOnHand is the stock the shop has now: new
// products get it as opening stock, existing ones are corrected to it, all through
// stock movements. planImport() changes nothing (the preview); applyImport() writes.

export const MAX_IMPORT_ROWS = 2000;
export const IMPORT_COLUMNS = [
  "masterSku", "name", "category", "subcategory", "brand", "grade", "size", "unit",
  "price", "gstRate", "qtyOnHand", "reorderLevel", "hsn",
] as const;
type Column = (typeof IMPORT_COLUMNS)[number];

const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9%₹]/g, "");

// Header names people use in their own sheets
const HEADER_ALIASES: Record<string, Column> = {
  mastersku: "masterSku", sku: "masterSku", cataloguecode: "masterSku", catalogcode: "masterSku", code: "masterSku", itemcode: "masterSku",
  name: "name", product: "name", productname: "name", item: "name", itemname: "name", material: "name", description: "name",
  category: "category", subcategory: "subcategory", type: "subcategory",
  brand: "brand", make: "brand", company: "brand",
  grade: "grade", size: "size", pack: "size", packsize: "size",
  unit: "unit", uom: "unit", units: "unit",
  price: "price", rate: "price", "price₹": "price", pricers: "price", priceinr: "price", sellingprice: "price", mrp: "price", rateperunit: "price",
  gst: "gstRate", gstrate: "gstRate", "gst%": "gstRate", gstpercent: "gstRate", tax: "gstRate",
  qtyonhand: "qtyOnHand", stock: "qtyOnHand", qty: "qtyOnHand", quantity: "qtyOnHand", currentstock: "qtyOnHand", stockqty: "qtyOnHand", openingstock: "qtyOnHand",
  reorderlevel: "reorderLevel", lowstock: "reorderLevel", lowstocklevel: "reorderLevel", minstock: "reorderLevel", minimumstock: "reorderLevel", reorder: "reorderLevel",
  hsn: "hsn", hsncode: "hsn",
};

// Unit names people type, mapped to the app's units (also the vendor plan's names)
const UNIT_ALIASES: Record<string, MaterialUnit> = {
  kg: "kg", kgs: "kg", kilogram: "kg", kilograms: "kg",
  bag: "bags", bags: "bags", bori: "bags",
  piece: "pieces", pieces: "pieces", pcs: "pieces", pc: "pieces", nos: "pieces", no: "pieces", number: "pieces", numbers: "pieces", unit: "pieces",
  brass: "brass",
  cft: "cubic feet", cubicfeet: "cubic feet", cubicfoot: "cubic feet", cuft: "cubic feet",
  cum: "cubic meter", m3: "cubic meter", cubicmeter: "cubic meter", cubicmetre: "cubic meter", cubicmeters: "cubic meter",
  l: "liters", ltr: "liters", ltrs: "liters", litre: "liters", litres: "liters", liter: "liters", liters: "liters",
  box: "boxes", boxes: "boxes",
  sqft: "sqft", sft: "sqft", squarefeet: "sqft", squarefoot: "sqft",
  m: "meter", mtr: "meter", mtrs: "meter", metre: "meter", metres: "meter", meter: "meter", meters: "meter", rmt: "meter",
  sheet: "sheets", sheets: "sheets",
  ton: "tons", tons: "tons", tonne: "tons", tonnes: "tons", mt: "tons",
};

export const normalizeUnit = (raw: string): MaterialUnit | null => {
  const exact = (MATERIAL_UNITS as readonly string[]).find((u) => u === raw.trim().toLowerCase());
  return (exact as MaterialUnit | undefined) ?? UNIT_ALIASES[squash(raw)] ?? null;
};

const normalizeCategory = (raw: string) => VENDOR_CATEGORIES.find((c) => c.toLowerCase() === raw.trim().toLowerCase()) ?? null;

/** "₹1,250.50", "Rs 410", "410" → paise; "" → undefined; anything else → NaN */
export const rupeesToPaise = (raw: string): number | undefined => {
  const s = raw.replace(/₹|rs\.?|inr|,|\s/gi, "");
  if (s === "") return undefined;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 && n <= 10_000_000 ? Math.round(n * 100) : NaN;
};

const toQty = (raw: string): number | undefined => {
  const s = raw.replace(/,|\s/g, "");
  if (s === "") return undefined;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 && n <= 10_000_000 ? roundQty(n) : NaN;
};

export interface ImportRow {
  /** Spreadsheet row number (the header is row 1) */
  row: number;
  values: Partial<Record<Column, string>>;
}

/** Reads the file; unknown columns are ignored and reported. */
export const readImportCsv = (text: string): { rows: ImportRow[]; ignoredColumns: string[]; error?: string } => {
  let cells: string[][];
  try {
    cells = parseCsvRows(text, { keepBlankLines: true });
  } catch (e) {
    return { rows: [], ignoredColumns: [], error: e instanceof Error ? e.message : "The file isn't a valid CSV" };
  }
  // Trailing blank lines aren't rows
  while (cells.length && cells[cells.length - 1].every((c) => c.trim() === "")) cells.pop();
  const [header, ...body] = cells;
  if (!header) return { rows: [], ignoredColumns: [], error: "The file is empty" };

  const columns = header.map((h) => HEADER_ALIASES[squash(h)] ?? null);
  const ignoredColumns = header.filter((h, i) => h.trim() && !columns[i]);
  if (!columns.includes("masterSku") && !columns.includes("name")) {
    return { rows: [], ignoredColumns, error: "The file needs a masterSku column or a name column" };
  }
  if (body.length > MAX_IMPORT_ROWS) {
    return { rows: [], ignoredColumns, error: `Import up to ${MAX_IMPORT_ROWS} rows at a time (this file has ${body.length})` };
  }

  const rows: ImportRow[] = [];
  body.forEach((cellsInRow, i) => {
    const values: Partial<Record<Column, string>> = {};
    columns.forEach((col, c) => {
      if (col && values[col] === undefined) values[col] = (cellsInRow[c] ?? "").trim();
    });
    if (Object.values(values).some((v) => v)) rows.push({ row: i + 2, values });
  });
  return { rows, ignoredColumns };
};

export type RowAction = "add" | "update" | "unchanged" | "error";

export interface RowPlan {
  row: number;
  action: RowAction;
  masterSku: string | null;
  name: string | null;
  /** true when this row's product isn't in the catalogue yet and will be added for every shop */
  addsToCatalogue: boolean;
  /** what an update changes, e.g. "price", "stock 40 → 55", "back in your products" */
  changes: string[];
  field?: string;
  message?: string;
}

/** A row plan plus the working applyImport needs */
export interface Internal extends RowPlan {
  item?: CatalogueEntry;
  typed?: Parameters<typeof linkCustomProduct>[0];
  key?: string;
  price?: number;
  gstRate?: number;
  reorderLevel?: number;
  stock?: number;
  existing?: ExistingProduct;
}

interface ExistingProduct {
  _id: unknown;
  masterSku: string;
  isActive: boolean;
  qtyOnHand: number;
  qtyReserved: number;
  reorderLevel: number;
  price?: { amount?: number | null; gstRate?: number };
}

const fail = (row: number, name: string | null, field: string, message: string): Internal => ({
  row, action: "error", masterSku: null, name, addsToCatalogue: false, changes: [], field, message,
});

/** Works out what each row would do. Writes nothing. */
export const planImport = async (vendorId: string, rows: ImportRow[]): Promise<Internal[]> => {
  await connect();
  const plans: Internal[] = [];

  for (const { row, values } of rows) {
    const typedName = values.name || null;

    // Shop's own numbers
    const price = rupeesToPaise(values.price ?? "");
    if (Number.isNaN(price)) { plans.push(fail(row, typedName, "price", `Price "${values.price}" isn't a number of rupees`)); continue; }
    let gstRate: number | undefined;
    if (values.gstRate) {
      gstRate = Number(values.gstRate.replace(/%|\s/g, ""));
      if (!(GST_RATES as readonly number[]).includes(gstRate)) { plans.push(fail(row, typedName, "gstRate", `GST must be one of ${GST_RATES.join(", ")}%`)); continue; }
    }
    const stock = toQty(values.qtyOnHand ?? "");
    if (Number.isNaN(stock)) { plans.push(fail(row, typedName, "qtyOnHand", `Stock "${values.qtyOnHand}" isn't a quantity`)); continue; }
    const reorderLevel = toQty(values.reorderLevel ?? "");
    if (Number.isNaN(reorderLevel)) { plans.push(fail(row, typedName, "reorderLevel", `Low-stock level "${values.reorderLevel}" isn't a quantity`)); continue; }

    // Which catalogue product the row is
    let item: CatalogueEntry | undefined;
    let typed: Internal["typed"];
    let key: string | undefined;
    if (values.masterSku) {
      item = await findCatalogueItem(values.masterSku);
      if (!item) { plans.push(fail(row, typedName, "masterSku", `"${values.masterSku}" isn't in the Xsite catalogue`)); continue; }
    } else {
      const category = normalizeCategory(values.category ?? "");
      if (!category) { plans.push(fail(row, typedName, "category", `Category "${values.category ?? ""}" isn't one of the 14 product categories`)); continue; }
      const unit = normalizeUnit(values.unit ?? "");
      if (!unit) { plans.push(fail(row, typedName, "unit", `Unit "${values.unit ?? ""}" isn't known. Use one of: ${MATERIAL_UNITS.join(", ")}`)); continue; }
      const parsed = newCustomProduct({
        name: values.name, category, unit, subcategory: values.subcategory, brand: values.brand, grade: values.grade,
        size: values.size, hsn: values.hsn, ...(gstRate !== undefined ? { price: { gstRate } } : {}),
      });
      if (!parsed.ok) { plans.push(fail(row, typedName, parsed.field, parsed.message)); continue; }
      typed = parsed.value;
      const match = await matchCustomProduct(typed);
      item = match.item ?? undefined;
      key = match.key;
    }

    plans.push({
      row, action: "add", masterSku: item?.masterSku ?? null, name: item?.name ?? typed?.name ?? null,
      addsToCatalogue: !item, changes: [], item, typed, key, price, gstRate, reorderLevel, stock,
    });
  }

  // The same product twice in one file: keep the first
  const seen = new Map<string, number>();
  for (const p of plans) {
    if (p.action === "error") continue;
    const id = p.masterSku ?? `new:${p.key}`;
    const first = seen.get(id);
    if (first !== undefined) Object.assign(p, { action: "error", field: "name", message: `Same product as row ${first}` });
    else seen.set(id, p.row);
  }

  // Products the shop already has (or removed): update instead of add
  const skus = plans.filter((p) => p.action !== "error" && p.masterSku).map((p) => p.masterSku!);
  const existing = skus.length
    ? ((await VendorProduct.find({ vendorId, masterSku: { $in: skus } })
        .select("masterSku isActive qtyOnHand qtyReserved reorderLevel price")
        .lean()) as unknown as ExistingProduct[])
    : [];
  const bySku = new Map(existing.map((e) => [e.masterSku, e]));

  for (const p of plans) {
    if (p.action === "error" || !p.masterSku) continue;
    const e = bySku.get(p.masterSku);
    if (!e) continue;
    p.existing = e;
    const changes: string[] = [];
    if (!e.isActive) changes.push("back in your products");
    if (p.price !== undefined && p.price !== (e.price?.amount ?? null)) changes.push("price");
    if (p.gstRate !== undefined && p.gstRate !== e.price?.gstRate) changes.push("GST");
    if (p.reorderLevel !== undefined && p.reorderLevel !== e.reorderLevel) changes.push("low-stock level");
    if (p.stock !== undefined && p.stock !== e.qtyOnHand) {
      if (p.stock < e.qtyReserved) {
        Object.assign(p, { action: "error", field: "qtyOnHand", message: `Stock can't go below ${e.qtyReserved}: that much is reserved for open orders` });
        continue;
      }
      changes.push(`stock ${e.qtyOnHand} → ${p.stock}`);
    }
    p.changes = changes;
    p.action = changes.length ? "update" : "unchanged";
  }
  return plans;
};

export const summarize = (plans: Internal[]) => ({
  rows: plans.length,
  add: plans.filter((p) => p.action === "add").length,
  update: plans.filter((p) => p.action === "update").length,
  unchanged: plans.filter((p) => p.action === "unchanged").length,
  errors: plans.filter((p) => p.action === "error").length,
  addsToCatalogue: new Set(plans.filter((p) => p.action !== "error" && p.addsToCatalogue).map((p) => p.key)).size,
});

/** What the API returns for each row (without the internal working) */
export const publicRow = (p: Internal): RowPlan => ({
  row: p.row,
  action: p.action,
  masterSku: p.masterSku,
  name: p.name,
  addsToCatalogue: p.addsToCatalogue,
  changes: p.changes,
  ...(p.field ? { field: p.field } : {}),
  ...(p.message ? { message: p.message } : {}),
});

/**
 * Carries out a plan: new catalogue products, then new shop products with their
 * opening stock (in one transaction), then updates row by row. A row that fails
 * while applying becomes an error row; the others still go through.
 */
export const applyImport = async (vendorId: string, loginUserId: string, plans: Internal[]) => {
  await connect();

  // 1. Products that aren't in the catalogue yet (once per product)
  const linked = new Map<string, CatalogueEntry>();
  for (const p of plans) {
    if (p.action !== "add" || p.item || !p.typed || !p.key) continue;
    if (!linked.has(p.key)) linked.set(p.key, (await linkCustomProduct(p.typed, { vendorId, loginUserId })).item);
    p.item = linked.get(p.key)!;
    p.masterSku = p.item.masterSku;
    p.name = p.item.name;
  }

  // 2. New shop products and their opening stock, all together
  const adds = plans.filter((p) => p.action === "add" && p.item);
  if (adds.length) {
    const docs: Record<string, unknown>[] = [];
    const moves: Record<string, unknown>[] = [];
    for (const p of adds) {
      const parsed = newFromCatalogue(p.item!, {
        ...(p.price !== undefined || p.gstRate !== undefined
          ? { price: { ...(p.price !== undefined ? { amount: p.price } : {}), ...(p.gstRate !== undefined ? { gstRate: p.gstRate } : {}) } }
          : {}),
        ...(p.reorderLevel !== undefined ? { reorderLevel: p.reorderLevel } : {}),
        ...(p.stock !== undefined ? { openingStock: p.stock } : {}),
      });
      if (!parsed.ok) {
        Object.assign(p, { action: "error", field: parsed.field, message: parsed.message });
        continue;
      }
      const { openingStock, ...product } = parsed.value;
      const _id = new Types.ObjectId();
      docs.push({ ...product, _id, vendorId, qtyOnHand: openingStock });
      if (openingStock > 0) {
        moves.push({
          vendorId, productId: _id, type: "inward", qty: openingStock, onHandChange: openingStock, reservedChange: 0,
          balanceAfter: openingStock, reservedAfter: 0, note: "Opening stock (spreadsheet import)", byUserId: loginUserId,
        });
      }
    }
    if (docs.length) {
      try {
        await withOptionalTransaction(async (session) => {
          const opts = session ? { session } : {};
          try {
            await VendorProduct.insertMany(docs, { ...opts, ordered: true });
            if (moves.length) await StockMovement.insertMany(moves, { ...opts, ordered: true });
          } catch (error) {
            // Without a replica set there is no transaction to roll back: undo by hand
            if (!session) await VendorProduct.deleteMany({ _id: { $in: docs.map((d) => d._id) } }).catch(() => undefined);
            throw error;
          }
        });
      } catch (error) {
        const duplicate = (error as { code?: number })?.code === 11000;
        for (const p of adds.filter((a) => a.action === "add")) {
          Object.assign(p, {
            action: "error",
            field: duplicate ? "masterSku" : "row",
            message: duplicate ? "Some of these products were added at the same moment. Import the file again." : "Couldn't add the products. Import the file again.",
          });
        }
      }
    }
  }

  // 3. Updates, row by row (stock through the stock service)
  for (const p of plans.filter((x) => x.action === "update" && x.existing)) {
    const product = await VendorProduct.findOne({ _id: p.existing!._id, vendorId });
    if (!product) {
      Object.assign(p, { action: "error", field: "masterSku", message: "This product was removed meanwhile" });
      continue;
    }
    product.isActive = true;
    if (p.price !== undefined && p.price !== (product.price?.amount ?? null)) {
      product.set("price.amount", p.price);
      product.set("price.asOf", new Date());
    }
    if (p.gstRate !== undefined) product.set("price.gstRate", p.gstRate);
    if (p.reorderLevel !== undefined) product.reorderLevel = p.reorderLevel;
    await product.save();

    if (p.stock !== undefined && p.stock !== product.qtyOnHand) {
      const delta = roundQty(p.stock - product.qtyOnHand);
      const result = await applyStockChange({
        vendorId, productId: String(product._id), type: "adjust", qty: Math.abs(delta), direction: delta > 0 ? "up" : "down",
        expectOnHand: product.qtyOnHand, note: "Stock count (spreadsheet import)", byUserId: loginUserId,
      });
      if (!result.ok) {
        Object.assign(p, { action: "error", field: "qtyOnHand", message: `Other changes saved, stock not changed: ${result.message}` });
      }
    }
  }

  return plans;
};

/** Spreadsheet text for the template download and the export */
export const productsToCsvRows = (
  products: {
    masterSku?: string | null; name: string; category: string; subcategory?: string | null; brand?: string | null; grade?: string | null;
    size?: string | null; unit: string; price?: { amount?: number | null; gstRate?: number }; qtyOnHand?: number;
    reorderLevel?: number; hsn?: string | null;
  }[]
) => [
  [...IMPORT_COLUMNS],
  ...products.map((p) => [
    p.masterSku ?? "", p.name, p.category, p.subcategory ?? "", p.brand ?? "", p.grade ?? "", p.size ?? "", p.unit,
    p.price?.amount === null || p.price?.amount === undefined ? "" : (p.price.amount / 100).toFixed(2),
    String(p.price?.gstRate ?? ""), String(p.qtyOnHand ?? 0), String(p.reorderLevel ?? 0), p.hsn ?? "",
  ]),
];

