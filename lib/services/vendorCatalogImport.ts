import { StockMovement } from "@/lib/models/Xsite/StockMovement";
import { computeStatus, VendorProduct } from "@/lib/models/Xsite/VendorProduct";
import { masterDefaults, masterItemBySku, masterItems } from "@/lib/services/materialsMaster";
import { normalizeUnit, parseProductDetails, parseQty, toNumber } from "@/lib/services/vendorProductInput";
import { changeOnHand, detailsUpdatePipeline, roundQty } from "@/lib/services/vendorStock";
import { parseCsv } from "@/lib/utils/csv";
import { logger } from "@/lib/utils/logger";

// Loads a vendor's catalogue in one go (Xsite-Vendor-Plan.md step 11):
//   importCatalogCsv  a CSV the vendor uploads; upserts by masterSku (or, for the
//                     vendor's own items without one, by name + unit)
//   addMasterItems    the one-tap pre-filled list from data/materials-master.csv
//
// Work is done in a few bulk writes, not one write per row, so a full master list
// (about 2,500 rows) imports quickly. Opening stock is written as "inward"
// movements; a changed stock count on an existing product goes through
// changeOnHand as an "adjust", so reserved stock is still protected.

export const IMPORT_COLUMNS = [
  "masterSku", "name", "category", "subcategory", "brand", "grade", "size", "unit",
  "price", "gstRate", "inclGst", "hsn", "qtyOnHand", "reorderLevel", "searchTokens",
] as const;

export const MAX_IMPORT_ROWS = 5000;
export const MAX_IMPORT_BYTES = 2 * 1024 * 1024;
const MAX_REPORTED_ERRORS = 100;

export interface ImportError {
  /** Line in the file (the header is line 1) */
  row: number;
  message: string;
}

export interface ImportSummary {
  added: number;
  updated: number;
  /** Existing products whose stock count changed */
  stockChanged: number;
  errors: ImportError[];
  /** How many errors there were in all, when more than errors.length */
  errorCount: number;
}

interface PlannedRow {
  row: number;
  key: string;
  /** Product fields from the file, in the shape parseProductDetails reads */
  body: Record<string, unknown>;
  /** Stock count from the file; null = not given */
  qty: number | null;
}

const PRODUCT_TEXT_COLUMNS = ["name", "category", "subcategory", "brand", "grade", "size", "unit", "hsn", "searchTokens"] as const;

const keyOf = (masterSku: string | undefined, name: unknown, unit: unknown) =>
  masterSku
    ? `sku:${masterSku}`
    : `custom:${String(name ?? "").trim().toLowerCase().replace(/\s+/g, " ")}|${normalizeUnit(unit) ?? String(unit ?? "")}`;

const yes = (v: string) => ["yes", "y", "true", "1"].includes(v.trim().toLowerCase());

/** Reads one CSV record. Only non-empty cells count, so a blank cell leaves the saved value alone. */
const planRow = (r: Record<string, string>, row: number): PlannedRow | ImportError => {
  const body: Record<string, unknown> = {};
  const sku = (r.masterSku ?? "").trim().toUpperCase() || undefined;

  // A known master item fills in whatever the vendor left out
  const master = sku ? masterItemBySku(sku) : undefined;
  if (master) {
    const d = masterDefaults(master);
    for (const [k, v] of Object.entries(d)) if (v !== undefined) body[k] = v;
  }
  if (sku) body.masterSku = sku;

  for (const col of PRODUCT_TEXT_COLUMNS) {
    const v = (r[col] ?? "").trim();
    if (v) body[col] = v;
  }
  const reorder = (r.reorderLevel ?? "").trim();
  if (reorder) body.reorderLevel = reorder;

  const price: Record<string, unknown> = { ...((body.price as object) ?? {}) };
  const rupees = (r.price ?? "").replace(/[₹,\s]/g, "");
  if (rupees) {
    const n = toNumber(rupees);
    if (n === null || n < 0) return { row, message: `Price "${r.price}" isn't a number of rupees.` };
    price.amount = Math.round(n * 100);
  }
  if ((r.gstRate ?? "").trim()) price.gstRate = (r.gstRate ?? "").replace("%", "").trim();
  if ((r.inclGst ?? "").trim()) price.inclGst = yes(r.inclGst);
  if (Object.keys(price).length) body.price = price;

  let qty: number | null = null;
  if ((r.qtyOnHand ?? "").trim()) {
    qty = parseQty(r.qtyOnHand);
    if (qty === null) return { row, message: `Stock "${r.qtyOnHand}" must be a number, 0 or more.` };
  }

  if (!sku && !body.name) return { row, message: "Each row needs a masterSku or a name." };
  return { row, key: keyOf(sku, body.name, body.unit), body, qty };
};

/** Parses and checks the file. Rows with problems are reported; the rest can still be imported. */
export const planCatalogCsv = (
  text: string
): { ok: false; message: string } | { ok: true; rows: PlannedRow[]; errors: ImportError[] } => {
  let parsed;
  try {
    parsed = parseCsv(text);
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : "The file isn't a valid CSV." };
  }
  const { header, records } = parsed;
  if (!header.includes("name") && !header.includes("masterSku")) {
    return { ok: false, message: `The first line must name the columns. Use: ${IMPORT_COLUMNS.join(",")}` };
  }
  if (records.length === 0) return { ok: false, message: "The file has no rows under the header." };
  if (records.length > MAX_IMPORT_ROWS) {
    return { ok: false, message: `A file can have at most ${MAX_IMPORT_ROWS} rows. Split it into smaller files.` };
  }

  const rows: PlannedRow[] = [];
  const errors: ImportError[] = [];
  const seen = new Map<string, number>();
  records.forEach((record, i) => {
    const row = i + 2;
    const planned = planRow(record, row);
    if ("message" in planned) {
      errors.push(planned);
      return;
    }
    const first = seen.get(planned.key);
    if (first) {
      errors.push({ row, message: `Same item as line ${first}. Keep one line per item.` });
      return;
    }
    seen.set(planned.key, row);
    rows.push(planned);
  });
  return { ok: true, rows, errors };
};

type Existing = { _id: unknown; masterSku?: string; name: string; unit: string; qtyOnHand: number; qtyReserved: number };

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Inserts new products and their opening stock; returns how many went in and per-row failures. */
const insertProducts = async (
  vendorId: string,
  items: { row: number; doc: Record<string, unknown>; qty: number }[],
  byUserId: string | undefined,
  errors: ImportError[]
): Promise<number> => {
  if (items.length === 0) return 0;
  const docs = items.map(({ doc, qty }) => {
    const full = { ...doc, vendorId, qtyOnHand: qty, qtyReserved: 0, isActive: true };
    return { ...full, status: computeStatus(full as { reorderLevel?: number; qtyOnHand: number }) };
  });

  let inserted: { _id: unknown; qtyOnHand: number }[] = [];
  try {
    inserted = (await VendorProduct.insertMany(docs, { ordered: false })) as unknown as typeof inserted;
  } catch (error) {
    // ordered: false keeps going past a bad row; report the ones that failed
    const e = error as { insertedDocs?: typeof inserted; writeErrors?: { index?: number; err?: { index?: number; errmsg?: string } }[] };
    inserted = e.insertedDocs ?? [];
    const failed = e.writeErrors ?? [];
    if (failed.length === 0 && inserted.length === 0) throw error;
    for (const w of failed) {
      const index = w.index ?? w.err?.index;
      const message = /E11000/.test(w.err?.errmsg ?? "") ? "This item is already in your list." : "Couldn't save this item.";
      if (index !== undefined && items[index]) errors.push({ row: items[index].row, message });
    }
  }

  const movements = inserted
    .filter((p) => p.qtyOnHand > 0)
    .map((p) => ({
      vendorId,
      productId: p._id,
      type: "inward",
      qty: p.qtyOnHand,
      balanceAfter: p.qtyOnHand,
      reservedAfter: 0,
      note: "Opening stock (import)",
      byUserId,
      at: new Date(),
    }));
  if (movements.length) {
    try {
      await StockMovement.insertMany(movements, { ordered: false });
    } catch (error) {
      // The stock numbers are right; only the opening history rows are missing
      logger.error("Import: opening stock history not fully written", { vendorId, error: errorMessage(error) });
    }
  }
  return inserted.length;
};

/** Imports a vendor's catalogue CSV. Returns the summary to show the vendor. */
export async function importCatalogCsv(input: { vendorId: string; text: string; byUserId?: string }): Promise<
  { ok: false; message: string } | ({ ok: true } & ImportSummary)
> {
  const plan = planCatalogCsv(input.text);
  if (!plan.ok) return plan;
  const errors = [...plan.errors];

  const existing = (await VendorProduct.find({ vendorId: input.vendorId })
    .select("_id masterSku name unit qtyOnHand qtyReserved")
    .lean()) as unknown as Existing[];
  const byKey = new Map(existing.map((p) => [keyOf(p.masterSku, p.name, p.unit), p]));

  const toInsert: { row: number; doc: Record<string, unknown>; qty: number }[] = [];
  const updates: { row: number; id: unknown; changes: Record<string, unknown> }[] = [];
  const counts: { row: number; product: Existing; qty: number }[] = [];

  for (const r of plan.rows) {
    const match = byKey.get(r.key);
    if (!match) {
      const parsed = parseProductDetails(r.body);
      if (!parsed.ok) {
        errors.push({ row: r.row, message: parsed.message });
        continue;
      }
      toInsert.push({ row: r.row, doc: parsed.value as unknown as Record<string, unknown>, qty: r.qty ?? 0 });
      continue;
    }

    // Existing product: only what the file gives changes. masterSku is the match key.
    const { masterSku: _key, ...editable } = r.body;
    void _key;
    const parsed = parseProductDetails(editable, { partial: true });
    if (!parsed.ok) {
      errors.push({ row: r.row, message: parsed.message });
      continue;
    }
    // A product deleted earlier comes back when it is imported again
    updates.push({ row: r.row, id: match._id, changes: { ...parsed.value, isActive: true } });
    if (r.qty !== null && roundQty(r.qty - match.qtyOnHand) !== 0) counts.push({ row: r.row, product: match, qty: r.qty });
  }

  const added = await insertProducts(input.vendorId, toInsert, input.byUserId, errors);

  let updated = 0;
  if (updates.length) {
    const result = await VendorProduct.bulkWrite(
      updates.map((u) => ({
        updateOne: {
          filter: { _id: u.id, vendorId: input.vendorId },
          // bulkWrite takes update pipelines; the driver's types don't say so
          update: detailsUpdatePipeline(u.changes) as unknown as Record<string, unknown>,
        },
      })),
      { ordered: false }
    );
    updated = result.matchedCount ?? updates.length;
  }

  // A different stock count is a correction; it can't take stock below what's reserved
  let stockChanged = 0;
  for (const c of counts) {
    try {
      const result = await changeOnHand({
        vendorId: input.vendorId,
        productId: String(c.product._id),
        type: "adjust",
        qty: roundQty(c.qty - c.product.qtyOnHand),
        note: "Stock count from import",
        byUserId: input.byUserId,
      });
      if (result.ok) stockChanged++;
      else if (result.reason === "below_reserved") {
        errors.push({ row: c.row, message: `Stock can't go below ${result.qtyReserved}, which is held for open orders.` });
      }
    } catch (error) {
      errors.push({ row: c.row, message: "Couldn't update the stock for this item." });
      logger.error("Import: stock count failed", { vendorId: input.vendorId, row: c.row, error: errorMessage(error) });
    }
  }

  errors.sort((a, b) => a.row - b.row);
  return {
    ok: true,
    added,
    updated,
    stockChanged,
    errors: errors.slice(0, MAX_REPORTED_ERRORS),
    errorCount: errors.length,
  };
}

/**
 * The pre-filled list: adds master items the vendor doesn't have yet, at 0 stock.
 * By default only the everyday ("core") items in the given categories. Items the
 * vendor deleted before are left deleted.
 */
export async function addMasterItems(input: {
  vendorId: string;
  categories?: string[];
  coreOnly?: boolean;
  byUserId?: string;
}): Promise<{ added: number; skipped: number }> {
  const categories = input.categories?.length ? new Set(input.categories) : null;
  const wanted = masterItems().filter(
    (item) => (!categories || categories.has(item.category)) && (!input.coreOnly || item.core)
  );

  const have = (await VendorProduct.find({ vendorId: input.vendorId, masterSku: { $exists: true } })
    .select("masterSku")
    .lean()) as unknown as { masterSku?: string }[];
  const haveSkus = new Set(have.map((p) => p.masterSku));
  const fresh = wanted.filter((item) => !haveSkus.has(item.masterSku));

  const errors: ImportError[] = [];
  const added = await insertProducts(
    input.vendorId,
    fresh.map((item, i) => ({ row: i, doc: masterDefaults(item), qty: 0 })),
    input.byUserId,
    errors
  );
  return { added, skipped: wanted.length - added };
}
