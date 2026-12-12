import { NextRequest } from "next/server";
import { Types, type ClientSession } from "mongoose";
import connect from "@/lib/db";
import { requireVendor, type VendorSession } from "@/lib/auth/vendor";
import { StockMovement } from "@/lib/models/Xsite/StockMovement";
import { VendorProduct } from "@/lib/models/Xsite/VendorProduct";
import { findCatalogueItem, linkCustomProduct, type CatalogueSource } from "@/lib/services/catalogue";
import { fieldErrorResponse } from "@/lib/services/vendorInput";
import { newCustomProduct, newFromCatalogue, toProductRow, type NewProduct, type ProductSource } from "@/lib/services/vendorProducts";
import { VENDOR_CATEGORIES } from "@/lib/services/vendorService";
import { STOCK_STATUSES } from "@/lib/services/vendorStock";
import { applyStockChange } from "@/lib/services/vendorStockService";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";
import { withOptionalTransaction } from "@/lib/utils/transaction-helper";

/**
 * Vendor products (Xsite-Vendor-Plan.md step 9). Only the calling vendor's own.
 *
 * GET  /api/vendor/products?category=&subcategory=&status=&q=&page=&limit=
 *      The shop's products (removed ones left out), plus counts by status and by
 *      category for the Stock tab's grid.
 *
 * POST /api/vendor/products
 *      From the catalogue: { masterSku, price?, reorderLevel?, openingStock? }
 *      Not in the list:    { name, category, unit, subcategory?, brand?, grade?, size?,
 *                            price?, reorderLevel?, hsn?, openingStock? }
 *                          matched to an existing catalogue product (same words in any
 *                          order, same category and unit) or added to the catalogue for
 *                          every shop (decision 12 Dec 2026). `catalogue` in the reply
 *                          says which.
 *      price is { amount (whole paise), gstRate, inclGst }. New products start at zero
 *      stock unless openingStock is given, which is recorded as an "inward" movement.
 *      Adding a catalogue product the shop removed earlier brings it back.
 */

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export async function GET(req: NextRequest) {
  const session = await requireVendor(req);
  if (session instanceof Response) return session;

  try {
    const { searchParams } = new URL(req.url);
    const page = Math.max(1, Math.floor(Number(searchParams.get("page")) || 1));
    const limit = Math.min(100, Math.max(1, Math.floor(Number(searchParams.get("limit")) || 50)));

    const filter: Record<string, unknown> = { vendorId: session.vendorId, isActive: true };
    const category = searchParams.get("category");
    if (category) filter.category = category;
    const subcategory = searchParams.get("subcategory");
    if (subcategory) filter.subcategory = subcategory;
    const status = searchParams.get("status");
    if (status && (STOCK_STATUSES as string[]).includes(status)) filter.status = status;
    const q = searchParams.get("q")?.trim().slice(0, 100);
    if (q) {
      // Every word must match one of the product's fields ("12 mm tmt", "ultratech 53")
      filter.$and = q.split(/\s+/).slice(0, 8).map((word) => {
        const rx = { $regex: escapeRegex(word), $options: "i" };
        return { $or: [{ name: rx }, { brand: rx }, { grade: rx }, { size: rx }, { masterSku: rx }, { searchTokens: rx }] };
      });
    }

    await connect();
    const [rows, total, grouped] = await Promise.all([
      VendorProduct.find(filter)
        .sort({ category: 1, subcategory: 1, name: 1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      VendorProduct.countDocuments(filter),
      VendorProduct.aggregate<{ _id: { category: string; status: string }; n: number }>([
        { $match: { vendorId: new Types.ObjectId(session.vendorId), isActive: true } },
        { $group: { _id: { category: "$category", status: "$status" }, n: { $sum: 1 } } },
      ]),
    ]);

    const counts = { total: 0, available: 0, low: 0, out: 0 };
    const byCategory = new Map<string, { category: string; total: number; available: number; low: number; out: number }>();
    for (const g of grouped) {
      const key = g._id.status as "available" | "low" | "out";
      counts.total += g.n;
      counts[key] += g.n;
      const row = byCategory.get(g._id.category) ?? { category: g._id.category, total: 0, available: 0, low: 0, out: 0 };
      row.total += g.n;
      row[key] += g.n;
      byCategory.set(g._id.category, row);
    }

    return successResponse(
      {
        products: (rows as unknown as ProductSource[]).map(toProductRow),
        total,
        page,
        limit,
        counts,
        // In the app's category order
        categories: VENDOR_CATEGORIES.filter((c) => byCategory.has(c)).map((c) => byCategory.get(c)!),
      },
      "Products"
    );
  } catch (error) {
    logger.error("GET /api/vendor/products error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to load your products", 500, error);
  }
}

/** Records opening stock as an "inward" movement in the same transaction as the product. */
const recordOpeningStock = async (
  session: VendorSession,
  productId: unknown,
  qty: number,
  balanceAfter: number,
  reservedAfter: number,
  db?: ClientSession
) => {
  if (qty <= 0) return;
  await StockMovement.create(
    [
      {
        vendorId: session.vendorId,
        productId,
        type: "inward",
        qty,
        onHandChange: qty,
        reservedChange: 0,
        balanceAfter,
        reservedAfter,
        note: "Opening stock",
        byUserId: session.loginUserId,
      },
    ],
    db ? { session: db } : {}
  );
};

export async function POST(req: NextRequest) {
  const session = await requireVendor(req);
  if (session instanceof Response) return session;

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return errorResponse("Invalid request body", 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return errorResponse("Invalid request body", 400);

  try {
    await connect();
    let parsed;
    // Where the product sits in the catalogue (reported back to the app)
    let catalogue: { masterSku: string; source: CatalogueSource; addedToCatalogue: boolean };
    if (body.masterSku !== undefined) {
      const item = await findCatalogueItem(body.masterSku);
      if (!item) return fieldErrorResponse("masterSku", "That product isn't in the Xsite catalogue", 404);
      parsed = newFromCatalogue(item, body);
      catalogue = { masterSku: item.masterSku, source: item.source, addedToCatalogue: false };
    } else {
      // Not picked from the catalogue: match it to a catalogue product (same words in
      // any order, same category and unit), or add it to the catalogue for every shop
      const custom = newCustomProduct(body);
      if (!custom.ok) return fieldErrorResponse(custom.field, custom.message);
      const link = await linkCustomProduct(custom.value, { vendorId: session.vendorId, loginUserId: session.loginUserId });
      parsed = newFromCatalogue(link.item, {
        // The shop's price, GST, low-stock level and opening stock; the identity is the
        // catalogue's (and its default GST rate when the shop didn't send one)
        ...(body.price !== undefined ? { price: body.price } : {}),
        ...(body.reorderLevel !== undefined ? { reorderLevel: body.reorderLevel } : {}),
        ...(body.openingStock !== undefined ? { openingStock: body.openingStock } : {}),
      });
      catalogue = { masterSku: link.item.masterSku, source: link.item.source, addedToCatalogue: link.created };
    }
    if (!parsed.ok) return fieldErrorResponse(parsed.field, parsed.message);
    const { openingStock, ...product } = parsed.value as NewProduct;
    const typedByShop = body.masterSku === undefined;

    {
      const existing = await VendorProduct.findOne({ vendorId: session.vendorId, masterSku: product.masterSku });
      if (existing?.isActive) {
        return fieldErrorResponse(
          typedByShop ? "name" : "masterSku",
          typedByShop ? `You already have this product: ${product.name}` : `${product.name} is already in your products`,
          409
        );
      }
      if (existing) {
        // Removed earlier: bring it back with its stock history, plus anything sent now
        // (stock goes through the stock service, so it can't overwrite a change made at the same moment)
        const restored = await withOptionalTransaction(async (db) => {
          existing.isActive = true;
          if (body.price !== undefined) existing.set("price", product.price);
          if (body.reorderLevel !== undefined) existing.reorderLevel = product.reorderLevel;
          await existing.save(db ? { session: db } : {});
          if (openingStock > 0) {
            const stock = await applyStockChange(
              {
                vendorId: session.vendorId,
                productId: String(existing._id),
                type: "inward",
                qty: openingStock,
                note: "Opening stock",
                byUserId: session.loginUserId,
              },
              db
            );
            if (!stock.ok) throw new Error(stock.message);
            return stock.product;
          }
          return existing.toObject() as unknown as ProductSource;
        });
        logger.info("Vendor product restored", { vendorId: session.vendorId, productId: String(restored._id) });
        return successResponse({ product: toProductRow(restored), restored: true, catalogue }, `${restored.name} is back in your products`);
      }
    }

    const created = await withOptionalTransaction(async (db) => {
      const [doc] = await VendorProduct.create([{ ...product, vendorId: session.vendorId, qtyOnHand: openingStock }], db ? { session: db } : {});
      await recordOpeningStock(session, doc._id, openingStock, openingStock, 0, db);
      return doc;
    });

    logger.info("Vendor product added", {
      vendorId: session.vendorId,
      productId: String(created._id),
      masterSku: product.masterSku ?? null,
      openingStock,
    });
    const message = catalogue.addedToCatalogue
      ? `${created.name} added. It's now in the Xsite catalogue for other shops too.`
      : typedByShop
        ? `${created.name} added (matched to the catalogue product)`
        : `${created.name} added`;
    return successResponse({ product: toProductRow(created.toObject()), restored: false, catalogue }, message, 201);
  } catch (caught: unknown) {
    const error = (caught ?? {}) as { code?: number; name?: string; errors?: Record<string, { message?: string }> };
    if (error.code === 11000) return fieldErrorResponse("masterSku", "This product is already in your products", 409);
    if (error.name === "ValidationError") {
      const [path, first] = Object.entries(error.errors ?? {})[0] ?? [];
      return fieldErrorResponse(path ?? "body", first?.message || "Some product details are not valid");
    }
    logger.error("POST /api/vendor/products error", { error: caught instanceof Error ? caught.message : String(caught) });
    return errorResponse("Failed to add the product", 500, caught);
  }
}
