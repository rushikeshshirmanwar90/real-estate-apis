import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { invalidIdError, readJsonObject, requireVendor } from "@/lib/auth/vendorSession";
import { VendorProduct } from "@/lib/models/Xsite/VendorProduct";
import { parseProductDetails, productFieldError, toProductJson } from "@/lib/services/vendorProductInput";
import { updateProductDetails } from "@/lib/services/vendorStock";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

/**
 * One of the signed-in vendor's products (Xsite-Vendor-Plan.md, step 9).
 *
 * GET    the product.
 * PATCH  edit details and price (same fields as POST /api/vendor/products, any
 *        subset). `images` may be sent as a list of URLs already on the product, to
 *        remove or reorder photos; new photos go through POST .../[id]/images.
 *        Stock can't be changed here: use POST /api/vendor/stock/adjust.
 * DELETE hides the product (soft delete). Refused while stock is reserved for
 *        open orders.
 *
 * Another vendor's product answers 404, the same as a missing one.
 */

type Ctx = { params: Promise<{ id: string }> };

const findOwn = (vendorId: string, id: string) =>
  VendorProduct.findOne({ _id: id, vendorId, isActive: true }).lean();

export async function GET(req: NextRequest, { params }: Ctx) {
  const session = await requireVendor(req);
  if (session instanceof Response) return session;
  const { id } = await params;
  const bad = invalidIdError(id);
  if (bad) return bad;

  try {
    await connect();
    const product = await findOwn(session.vendorId, id);
    if (!product) return errorResponse("Product not found", 404);
    return successResponse(toProductJson(product), "Product");
  } catch (error) {
    logger.error("GET /api/vendor/products/[id] error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to load the product", 500, error);
  }
}

export async function PATCH(req: NextRequest, { params }: Ctx) {
  const session = await requireVendor(req);
  if (session instanceof Response) return session;
  const { id } = await params;
  const bad = invalidIdError(id);
  if (bad) return bad;

  const body = await readJsonObject(req);
  if (!body) return errorResponse("Send the changes as a JSON object", 400);

  for (const key of ["qtyOnHand", "qtyReserved", "status"]) {
    if (key in body) return errorResponse("Stock can't be changed here. Use Add stock or Adjust instead.", 400);
  }
  if ("masterSku" in body) return errorResponse("The master item code can't be changed.", 400);

  const parsed = parseProductDetails(body, { partial: true });
  if (!parsed.ok) return productFieldError(parsed.field, parsed.message);
  const changes: Record<string, unknown> = { ...parsed.value };

  try {
    await connect();
    const current = (await findOwn(session.vendorId, id)) as { images?: { url: string; publicId?: string }[] } | null;
    if (!current) return errorResponse("Product not found", 404);

    if ("images" in body) {
      if (!Array.isArray(body.images)) return errorResponse("images must be a list of photo URLs", 400);
      const saved = new Map((current.images ?? []).map((img) => [img.url, img]));
      const kept: { url: string; publicId?: string }[] = [];
      for (const url of body.images) {
        const img = typeof url === "string" ? saved.get(url) : undefined;
        if (!img) return errorResponse("Add new photos with the photo upload, not here.", 400);
        if (!kept.includes(img)) kept.push(img);
      }
      changes.images = kept;
    }

    if (Object.keys(changes).length === 0) return errorResponse("Nothing to change", 400);

    const product = await updateProductDetails(session.vendorId, id, changes);
    if (!product) return errorResponse("Product not found", 404);
    return successResponse(toProductJson(product), "Product saved");
  } catch (error) {
    logger.error("PATCH /api/vendor/products/[id] error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to save the product", 500, error);
  }
}

export async function DELETE(req: NextRequest, { params }: Ctx) {
  const session = await requireVendor(req);
  if (session instanceof Response) return session;
  const { id } = await params;
  const bad = invalidIdError(id);
  if (bad) return bad;

  try {
    await connect();
    // Only when nothing is reserved, checked in the same write
    const result = await VendorProduct.updateOne(
      { _id: id, vendorId: session.vendorId, isActive: true, qtyReserved: { $lte: 0 } },
      { $set: { isActive: false } }
    );
    if (result.modifiedCount === 0) {
      const exists = await VendorProduct.exists({ _id: id, vendorId: session.vendorId, isActive: true });
      if (!exists) return errorResponse("Product not found", 404);
      return errorResponse("Some of this stock is held for open orders. Finish or cancel them first.", 409);
    }
    logger.info("Vendor product removed", { vendorId: session.vendorId, productId: id });
    return successResponse({ _id: id }, "Product removed");
  } catch (error) {
    logger.error("DELETE /api/vendor/products/[id] error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to remove the product", 500, error);
  }
}
