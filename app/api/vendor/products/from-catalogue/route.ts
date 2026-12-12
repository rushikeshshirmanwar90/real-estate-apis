import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { requireVendor } from "@/lib/auth/vendor";
import { VendorProduct } from "@/lib/models/Xsite/VendorProduct";
import { findCatalogueItem, type CatalogueEntry } from "@/lib/services/catalogue";
import { newFromCatalogue } from "@/lib/services/vendorProducts";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

/**
 * POST /api/vendor/products/from-catalogue  { masterSkus: string[] }  (up to 200)
 * (Xsite-Vendor-Plan.md step 9) Adds several catalogue products at once from the
 * "Add from catalogue" screen, each at zero stock with no price yet (decision
 * 11 Dec 2026). Products the shop already has are skipped; ones it removed
 * earlier are brought back. Returns what happened to each SKU.
 */
const MAX_PER_REQUEST = 200;

export async function POST(req: NextRequest) {
  const session = await requireVendor(req);
  if (session instanceof Response) return session;

  let body: { masterSkus?: unknown };
  try {
    body = await req.json();
  } catch {
    return errorResponse("Invalid request body", 400);
  }
  const raw = Array.isArray(body?.masterSkus) ? body.masterSkus : null;
  if (!raw || raw.length === 0) return errorResponse("Choose at least one product", 400);
  if (raw.length > MAX_PER_REQUEST) return errorResponse(`Add up to ${MAX_PER_REQUEST} products at a time`, 400);

  const skus = Array.from(new Set(raw.filter((s): s is string => typeof s === "string").map((s) => s.trim().toUpperCase())));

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

    logger.info("Vendor products added from catalogue", { vendorId: session.vendorId, added, restored, skipped: alreadyAdded.length });
    const total = added + restored;
    return successResponse(
      { added, restored, alreadyAdded, unknown },
      total === 0 ? "Nothing new to add" : `${total} product${total === 1 ? "" : "s"} added to your stock list`,
      total > 0 ? 201 : 200
    );
  } catch (error) {
    logger.error("POST /api/vendor/products/from-catalogue error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to add the products", 500, error);
  }
}
