import { NextRequest } from "next/server";
import { Types } from "mongoose";
import connect from "@/lib/db";
import { pageParams, readJsonObject, requireVendor } from "@/lib/auth/vendorSession";
import { STOCK_STATUSES, VendorProduct, type StockStatus } from "@/lib/models/Xsite/VendorProduct";
import {
  parseProductDetails,
  parseQty,
  productFieldError,
  toProductJson,
} from "@/lib/services/vendorProductInput";
import { changeOnHand, createProductWithStock, updateProductDetails } from "@/lib/services/vendorStock";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";
import { productSearchFilter } from "@/lib/services/productSearch";

/**
 * The signed-in vendor's products (Xsite-Vendor-Plan.md, step 9).
 *
 * GET  ?category=&q=&status=available|low|out|in_stock&page=&limit=
 *      Only this vendor's live (not deleted) products, by name. in_stock is
 *      available + low: the Stock tab's main list, which leaves out products whose
 *      free quantity is 0 (they sit under "Out of stock" and builders don't see
 *      them until stock is added). No status: every product. Also returns
 *      `counts`: per category, how many are available / low / out (the Stock tab grid).
 * POST Creates a product. Body: name, category, unit, and optionally masterSku,
 *      subcategory, brand, grade, size, hsn, specs, price { amount (paise),
 *      gstRate, inclGst }, reorderLevel, searchTokens, qtyOnHand (opening stock,
 *      written as an "inward" movement). Stock can't be changed by edits later;
 *      use POST /api/vendor/stock/adjust.
 */

export async function GET(req: NextRequest) {
  const session = await requireVendor(req);
  if (session instanceof Response) return session;

  const params = req.nextUrl.searchParams;
  const { page, limit, skip } = pageParams(params);
  const vendorObjectId = new Types.ObjectId(session.vendorId);

  const filter: Record<string, unknown> = { vendorId: vendorObjectId, isActive: true };
  const category = params.get("category");
  if (category) filter.category = category.slice(0, 60);
  const status = params.get("status");
  if (status === "in_stock") {
    filter.status = { $in: ["available", "low"] };
  } else if (status) {
    if (!STOCK_STATUSES.includes(status as StockStatus)) {
      return errorResponse("status must be available, low, out or in_stock", 400);
    }
    filter.status = status;
  }
  const search = productSearchFilter(params.get("q") ?? "");
  if (search) Object.assign(filter, search);

  try {
    await connect();
    const [products, total, countRows] = await Promise.all([
      VendorProduct.find(filter).sort({ name: 1, _id: 1 }).skip(skip).limit(limit).lean(),
      VendorProduct.countDocuments(filter),
      VendorProduct.aggregate([
        { $match: { vendorId: vendorObjectId, isActive: true } },
        { $group: { _id: { category: "$category", status: "$status" }, n: { $sum: 1 } } },
      ]),
    ]);

    const counts: Record<string, Record<StockStatus, number>> = {};
    for (const row of countRows as { _id: { category: string; status: StockStatus }; n: number }[]) {
      const c = (counts[row._id.category] ??= { available: 0, low: 0, out: 0 });
      if (row._id.status in c) c[row._id.status] = row.n;
    }

    return successResponse(
      { products: products.map(toProductJson), page, limit, total, hasMore: skip + products.length < total, counts },
      "Products"
    );
  } catch (error) {
    logger.error("GET /api/vendor/products error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to load your products", 500, error);
  }
}

export async function POST(req: NextRequest) {
  const session = await requireVendor(req);
  if (session instanceof Response) return session;

  const body = await readJsonObject(req);
  if (!body) return errorResponse("Send the product as a JSON object", 400);

  const parsed = parseProductDetails(body, { partial: false });
  if (!parsed.ok) return productFieldError(parsed.field, parsed.message);
  const { masterSku, ...details } = parsed.value;

  const openingQty = body.qtyOnHand === undefined || body.qtyOnHand === "" ? 0 : parseQty(body.qtyOnHand);
  if (openingQty === null) return productFieldError("qtyOnHand", "Opening stock must be a number, 0 or more.");

  try {
    await connect();

    if (masterSku) {
      const existing = (await VendorProduct.findOne({ vendorId: session.vendorId, masterSku })
        .select("_id isActive")
        .lean()) as { _id: unknown; isActive: boolean } | null;

      if (existing?.isActive) {
        return productFieldError("masterSku", "This item is already in your list. Edit it there instead.", 409);
      }
      if (existing) {
        // Deleted earlier: bring the same row back so its stock history stays together
        const productId = String(existing._id);
        await VendorProduct.updateOne({ _id: existing._id, vendorId: session.vendorId }, { $set: { isActive: true } });
        let product = await updateProductDetails(session.vendorId, productId, { ...details });
        if (openingQty > 0) {
          const change = await changeOnHand({
            vendorId: session.vendorId,
            productId,
            type: "inward",
            qty: openingQty,
            note: "Opening stock",
            byUserId: session.loginUserId,
          });
          if (change.ok) product = change.product;
        }
        if (!product) return errorResponse("Product not found", 404);
        return successResponse(toProductJson(product), "Product added back to your list", 201);
      }
    }

    const product = await createProductWithStock({
      vendorId: session.vendorId,
      details: { ...details, ...(masterSku ? { masterSku } : {}) },
      openingQty,
      byUserId: session.loginUserId,
    });
    logger.info("Vendor product created", { vendorId: session.vendorId, productId: String(product._id) });
    return successResponse(toProductJson(product), "Product added", 201);
  } catch (error) {
    if ((error as { code?: number })?.code === 11000) {
      return productFieldError("masterSku", "This item is already in your list. Edit it there instead.", 409);
    }
    if ((error as { name?: string })?.name === "ValidationError") {
      return errorResponse((error as Error).message, 400);
    }
    logger.error("POST /api/vendor/products error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to add the product", 500, error);
  }
}
