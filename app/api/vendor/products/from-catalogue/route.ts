import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { requireVendor } from "@/lib/auth/vendor";
import { VendorProduct } from "@/lib/models/Xsite/VendorProduct";
import { findCatalogueItem, type CatalogueEntry } from "@/lib/services/catalogue";
import { newFromCatalogue } from "@/lib/services/vendorProducts";
import { roundQty } from "@/lib/services/vendorStock";
import { applyStockChange } from "@/lib/services/vendorStockService";
import { fieldErrorResponse } from "@/lib/services/vendorInput";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

/**
 * POST /api/vendor/products/from-catalogue  (up to 200 products)
 *   { items: [{ masterSku, qty? }] }   or   { masterSkus: string[] }
 * (Xsite-Vendor-Plan.md step 9) Adds several catalogue products at once from the
 * "Add from catalogue" screen, with no price yet. Each starts with the quantity
 * the shop entered (12 Dec 2026), recorded as "Opening stock" in its history,
 * or at zero stock without one. Products the shop already has are skipped (their
 * stock is not touched); ones it removed earlier are brought back. Returns what
 * happened to each SKU.
 */
const MAX_PER_REQUEST = 200;
const MAX_QTY = 10_000_000;

export async function POST(req: NextRequest) {
  const session = await requireVendor(req);
  if (session instanceof Response) return session;

  let body: { masterSkus?: unknown; items?: unknown };
  try {
    body = await req.json();
  } catch {
    return errorResponse("Invalid request body", 400);
  }
  const raw: unknown[] | null = Array.isArray(body?.items) ? body.items : Array.isArray(body?.masterSkus) ? body.masterSkus : null;
  if (!raw || raw.length === 0) return errorResponse("Choose at least one product", 400);
  if (raw.length > MAX_PER_REQUEST) return errorResponse(`Add up to ${MAX_PER_REQUEST} products at a time`, 400);

  // SKU → opening quantity (0 = none)
  const qtyBySku = new Map<string, number>();
  for (const entry of raw) {
    const sku = typeof entry === "string" ? entry : (entry as { masterSku?: unknown } | null)?.masterSku;
    if (typeof sku !== "string" || !sku.trim()) continue;
    const rawQty = typeof entry === "string" ? undefined : (entry as { qty?: unknown }).qty;
    const qty = rawQty === undefined || rawQty === null || rawQty === "" ? 0 : Number(rawQty);
    if (!Number.isFinite(qty) || qty < 0 || qty > MAX_QTY) {
      return fieldErrorResponse("qty", `Enter a quantity of 0 or more for ${sku.trim().toUpperCase()}`);
    }
    qtyBySku.set(sku.trim().toUpperCase(), roundQty(qty));
  }
  const skus = Array.from(qtyBySku.keys());
  if (skus.length === 0) return errorResponse("Choose at least one product", 400);

  try {
    // The Xsite list plus products added by shops
    const found = new Map<string, CatalogueEntry>();
    for (const s of skus) {
      const item = await findCatalogueItem(s);
      if (item) found.set(s, item);
    }
    const unknown = skus.filter((s) => !found.has(s));
    const known = skus.filter((s) => found.has(s));

    await connect();
    const existing = (await VendorProduct.find({ vendorId: session.vendorId, masterSku: { $in: known } })
      .select("masterSku isActive")
      .lean()) as unknown as { _id: unknown; masterSku: string; isActive: boolean }[];
    const alreadyAdded = existing.filter((p) => p.isActive).map((p) => p.masterSku);
    const removed = existing.filter((p) => !p.isActive);
    const have = new Set(existing.map((p) => p.masterSku));

    let restored = 0;
    if (removed.length > 0) {
      const res = await VendorProduct.updateMany(
        { _id: { $in: removed.map((p) => p._id) }, vendorId: session.vendorId },
        { $set: { isActive: true } }
      );
      restored = res.modifiedCount;
    }

    const docs = known
      .filter((s) => !have.has(s))
      .map((s) => {
        const parsed = newFromCatalogue(found.get(s)!);
        if (!parsed.ok) throw new Error(`Catalogue item ${s} is invalid: ${parsed.message}`);
        // Catalogue products start at zero stock with no price yet
        const product: Record<string, unknown> = { ...parsed.value, vendorId: session.vendorId };
        delete product.openingStock;
        return product;
      });

    let added = 0;
    if (docs.length > 0) {
      try {
        const inserted = await VendorProduct.insertMany(docs, { ordered: false });
        added = inserted.length;
      } catch (caught: unknown) {
        // Another request added some of these at the same moment: count the rest
        const error = caught as { code?: number; insertedDocs?: unknown[]; writeErrors?: { code?: number }[] };
        const onlyDuplicates = (error.writeErrors ?? []).every((w) => w.code === 11000) || error.code === 11000;
        if (!onlyDuplicates) throw caught;
        added = error.insertedDocs?.length ?? 0;
      }
    }

    // Opening stock for the products added or brought back by this request,
    // through the normal stock path so each gets an "Opening stock" movement
    const already = new Set(alreadyAdded);
    const toStock = known.filter((s) => !already.has(s) && (qtyBySku.get(s) ?? 0) > 0);
    let stocked = 0;
    const stockFailed: string[] = [];
    if (toStock.length > 0) {
      const rows = (await VendorProduct.find({ vendorId: session.vendorId, masterSku: { $in: toStock }, isActive: true })
        .select("_id masterSku")
        .lean()) as unknown as { _id: unknown; masterSku: string }[];
      const idBySku = new Map(rows.map((r) => [r.masterSku, String(r._id)]));
      for (const sku of toStock) {
        const productId = idBySku.get(sku);
        const result = productId
          ? await applyStockChange({
              vendorId: session.vendorId,
              productId,
              type: "inward",
              qty: qtyBySku.get(sku)!,
              note: "Opening stock",
              byUserId: session.loginUserId,
            })
          : null;
        if (result?.ok) stocked++;
        else stockFailed.push(sku);
      }
      if (stockFailed.length > 0) logger.warn("Opening stock not recorded", { vendorId: session.vendorId, stockFailed });
    }

    logger.info("Vendor products added from catalogue", { vendorId: session.vendorId, added, restored, stocked, skipped: alreadyAdded.length });
    const total = added + restored;
    const message =
      total === 0
        ? "Nothing new to add"
        : `${total} product${total === 1 ? "" : "s"} added${stocked > 0 ? `, ${stocked} with stock` : " to your stock list"}` +
          (stockFailed.length > 0 ? `. Stock wasn't saved for ${stockFailed.length}; add it from the Stock tab` : "");
    return successResponse({ added, restored, alreadyAdded, unknown, stocked, stockFailed }, message, total > 0 ? 201 : 200);
  } catch (error) {
    logger.error("POST /api/vendor/products/from-catalogue error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to add the products", 500, error);
  }
}
