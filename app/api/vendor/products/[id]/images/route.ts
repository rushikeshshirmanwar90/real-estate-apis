import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { requireVendor } from "@/lib/auth/vendor";
import { VendorProduct } from "@/lib/models/Xsite/VendorProduct";
import { uploadImage } from "@/lib/services/imageUpload";
import { toProductRow, type ProductSource } from "@/lib/services/vendorProducts";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";
import { isValidObjectId } from "@/lib/utils/validation";

/**
 * Product photos (Xsite-Vendor-Plan.md step 9), through the existing Cloudinary
 * helper (lib/services/imageUpload.ts), like the owner portal's uploads.
 *
 * POST   multipart: file=<image>      adds a photo (PNG, JPG or WebP, up to 5 MB; 6 per product)
 * DELETE ?url=<photo url>             removes it from the product
 */
type Ctx = { params: Promise<{ id: string }> };

// SVG is left out: it can carry scripts
const ALLOWED_MIME_TYPES = ["image/png", "image/jpeg", "image/jpg", "image/webp"];
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_IMAGES = 6;
const FOLDER = process.env.CLOUDINARY_VENDOR_PRODUCT_FOLDER || "vendor-products";

export async function POST(req: NextRequest, { params }: Ctx) {
  const session = await requireVendor(req);
  if (session instanceof Response) return session;
  const { id } = await params;
  if (!isValidObjectId(id)) return errorResponse("Product not found", 404);

  try {
    if (!(req.headers.get("content-type") || "").includes("multipart/form-data")) {
      return errorResponse("Send the photo as multipart/form-data with a 'file' field", 400);
    }
    const form = await req.formData();
    const file = form.get("file");
    if (!file || typeof file === "string") return errorResponse("A 'file' field with the photo is required", 400);
    const mimeType = (file.type || "").toLowerCase();
    if (!ALLOWED_MIME_TYPES.includes(mimeType)) return errorResponse("Photo must be a PNG, JPG or WebP file", 415);
    if (file.size > MAX_BYTES) return errorResponse("Photo is too large. Maximum size is 5 MB", 413);

    await connect();
    const product = (await VendorProduct.findOne({ _id: id, vendorId: session.vendorId, isActive: true })
      .select("images")
      .lean()) as { images?: unknown[] } | null;
    if (!product) return errorResponse("Product not found", 404);
    if ((product.images?.length ?? 0) >= MAX_IMAGES) {
      return errorResponse(`A product can have up to ${MAX_IMAGES} photos. Remove one first.`, 409);
    }

    const result = await uploadImage({
      buffer: Buffer.from(await file.arrayBuffer()),
      mimeType,
      fileName: file.name || "product",
      folder: FOLDER,
    });
    if (!result.ok) {
      logger.error("Vendor product photo upload failed", { vendorId: session.vendorId, productId: id, message: result.message });
      return errorResponse(`Failed to upload the photo: ${result.message}`, 502);
    }

    // Only if there is still room (two uploads at once can't go past the limit)
    const updated = await VendorProduct.findOneAndUpdate(
      { _id: id, vendorId: session.vendorId, isActive: true, [`images.${MAX_IMAGES - 1}`]: { $exists: false } },
      { $push: { images: { url: result.image.url, publicId: result.image.publicId } } },
      { new: true }
    ).lean();
    if (!updated) return errorResponse(`A product can have up to ${MAX_IMAGES} photos. Remove one first.`, 409);

    logger.info("Vendor product photo added", { vendorId: session.vendorId, productId: id, bytes: result.image.bytes });
    return successResponse(toProductRow(updated as unknown as ProductSource), "Photo added", 201);
  } catch (error) {
    logger.error("POST /api/vendor/products/[id]/images error", { id, error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to add the photo", 500, error);
  }
}

export async function DELETE(req: NextRequest, { params }: Ctx) {
  const session = await requireVendor(req);
  if (session instanceof Response) return session;
  const { id } = await params;
  if (!isValidObjectId(id)) return errorResponse("Product not found", 404);

  const url = new URL(req.url).searchParams.get("url");
  if (!url) return errorResponse("Say which photo to remove (?url=)", 400);

  try {
    await connect();
    const updated = await VendorProduct.findOneAndUpdate(
      { _id: id, vendorId: session.vendorId, isActive: true, "images.url": url },
      { $pull: { images: { url } } },
      { new: true }
    ).lean();
    if (!updated) return errorResponse("Photo not found on this product", 404);
    return successResponse(toProductRow(updated as unknown as ProductSource), "Photo removed");
  } catch (error) {
    logger.error("DELETE /api/vendor/products/[id]/images error", { id, error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to remove the photo", 500, error);
  }
}
