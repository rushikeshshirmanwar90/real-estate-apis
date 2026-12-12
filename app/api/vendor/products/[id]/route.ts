import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { requireVendor } from "@/lib/auth/vendor";
import { VendorProduct } from "@/lib/models/Xsite/VendorProduct";
import { fieldErrorResponse } from "@/lib/services/vendorInput";
import { productChanges, toProductRow, type ProductSource } from "@/lib/services/vendorProducts";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";
import { isValidObjectId } from "@/lib/utils/validation";

/**
 * One of the vendor's products (Xsite-Vendor-Plan.md step 9). Another shop's
 * product answers 404, the same as one that doesn't exist.
 *
 * GET    the product
 * PATCH  edit details and price. Catalogue products: price, GST, reorder level and
 *        HSN only. Stock can't be set here (step 10's stock in / adjust does that).
 * DELETE remove it from the shop (kept with its stock history, can be added back).
 *        Refused while open orders have stock reserved.
 */
type Ctx = { params: Promise<{ id: string }> };

const NOT_FOUND = "Product not found";

export async function GET(req: NextRequest, { params }: Ctx) {
  const session = await requireVendor(req);
  if (session instanceof Response) return session;
  const { id } = await params;
  if (!isValidObjectId(id)) return errorResponse(NOT_FOUND, 404);

  try {
    await connect();
    const product = await VendorProduct.findOne({ _id: id, vendorId: session.vendorId }).lean();
    if (!product) return errorResponse(NOT_FOUND, 404);
    return successResponse(toProductRow(product as unknown as ProductSource), "Product");
  } catch (error) {
    logger.error("GET /api/vendor/products/[id] error", { id, error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to load the product", 500, error);
  }
}

export async function PATCH(req: NextRequest, { params }: Ctx) {
  const session = await requireVendor(req);
  if (session instanceof Response) return session;
  const { id } = await params;
  if (!isValidObjectId(id)) return errorResponse(NOT_FOUND, 404);

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return errorResponse("Invalid request body", 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return errorResponse("Invalid request body", 400);

  try {
    await connect();
    const product = await VendorProduct.findOne({ _id: id, vendorId: session.vendorId, isActive: true });
    if (!product) return errorResponse(NOT_FOUND, 404);

    const parsed = productChanges(product, body);
    if (!parsed.ok) return fieldErrorResponse(parsed.field, parsed.message);

    for (const [path, value] of Object.entries(parsed.value.set)) product.set(path, value);
    for (const path of parsed.value.unset) product.set(path, undefined);
    // save() re-checks every field and works the status out again (reorder level may have changed)
    await product.save();

    logger.info("Vendor product updated", { vendorId: session.vendorId, productId: id, fields: [...Object.keys(parsed.value.set), ...parsed.value.unset] });
    return successResponse(toProductRow(product.toObject()), "Product saved");
  } catch (caught: unknown) {
    const error = (caught ?? {}) as { name?: string; errors?: Record<string, { message?: string }> };
    if (error.name === "ValidationError") {
      const [path, first] = Object.entries(error.errors ?? {})[0] ?? [];
      return fieldErrorResponse(path ?? "body", first?.message || "Some product details are not valid");
    }
    logger.error("PATCH /api/vendor/products/[id] error", { id, error: caught instanceof Error ? caught.message : String(caught) });
    return errorResponse("Failed to save the product", 500, caught);
  }
}

export async function DELETE(req: NextRequest, { params }: Ctx) {
  const session = await requireVendor(req);
  if (session instanceof Response) return session;
  const { id } = await params;
  if (!isValidObjectId(id)) return errorResponse(NOT_FOUND, 404);

  try {
    await connect();
    // Conditional update: a reservation landing at the same moment keeps the product
    const res = await VendorProduct.updateOne(
      { _id: id, vendorId: session.vendorId, isActive: true, qtyReserved: { $lte: 0 } },
      { $set: { isActive: false } }
    );
    if (res.modifiedCount === 0) {
      const product = (await VendorProduct.findOne({ _id: id, vendorId: session.vendorId, isActive: true })
        .select("qtyReserved")
        .lean()) as { qtyReserved?: number } | null;
      if (!product) return errorResponse(NOT_FOUND, 404);
      return errorResponse("This product has stock reserved for open orders. Finish or cancel those orders first.", 409);
    }
    logger.info("Vendor product removed", { vendorId: session.vendorId, productId: id });
    return successResponse({ _id: id, isActive: false }, "Product removed. You can add it back from the catalogue.");
  } catch (error) {
    logger.error("DELETE /api/vendor/products/[id] error", { id, error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to remove the product", 500, error);
  }
}
