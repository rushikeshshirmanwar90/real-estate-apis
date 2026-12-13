import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { invalidIdError, requireVendor } from "@/lib/auth/vendorSession";
import { MAX_PRODUCT_IMAGES, VendorProduct } from "@/lib/models/Xsite/VendorProduct";
import { uploadImage } from "@/lib/services/imageUpload";
import { toProductJson } from "@/lib/services/vendorProductInput";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

/**
 * POST /api/vendor/products/[id]/images — adds one photo to a product
 * (Xsite-Vendor-Plan.md, step 9). multipart/form-data with a "file" field.
 * Uses the existing Cloudinary helper. At most MAX_PRODUCT_IMAGES photos;
 * remove photos with PATCH /api/vendor/products/[id] { images: [...urls to keep] }.
 */

const ALLOWED_MIME_TYPES = ["image/png", "image/jpeg", "image/jpg", "image/webp"];
const MAX_BYTES = 8 * 1024 * 1024;
const FOLDER = process.env.CLOUDINARY_VENDOR_PRODUCT_FOLDER || "vendor-products";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await requireVendor(req);
  if (session instanceof Response) return session;
  const { id } = await params;
  const bad = invalidIdError(id);
  if (bad) return bad;

  try {
    if (!(req.headers.get("content-type") || "").includes("multipart/form-data")) {
      return errorResponse("Send the photo as multipart/form-data with a 'file' field", 400);
    }
    const form = await req.formData();
    const file = form.get("file");
    if (!file || typeof file === "string") return errorResponse("A 'file' field with the photo is required", 400);

    const mimeType = (file.type || "").toLowerCase();
    if (!ALLOWED_MIME_TYPES.includes(mimeType)) return errorResponse("Photo must be a PNG, JPG or WebP file", 415);
    if (file.size > MAX_BYTES) return errorResponse(`Photo is too large. Maximum size is ${MAX_BYTES / (1024 * 1024)} MB`, 413);

    await connect();
    // Check before uploading, so a full or missing product doesn't waste an upload
    const product = (await VendorProduct.findOne({ _id: id, vendorId: session.vendorId, isActive: true })
      .select("images")
      .lean()) as { images?: unknown[] } | null;
    if (!product) return errorResponse("Product not found", 404);
    if ((product.images?.length ?? 0) >= MAX_PRODUCT_IMAGES) {
      return errorResponse(`A product can have at most ${MAX_PRODUCT_IMAGES} photos. Remove one first.`, 409);
    }

    const upload = await uploadImage({
      buffer: Buffer.from(await file.arrayBuffer()),
      mimeType,
      fileName: file.name || "product",
      folder: FOLDER,
    });
    if (!upload.ok) {
      logger.error("Vendor product photo upload failed", { vendorId: session.vendorId, message: upload.message });
      return errorResponse(`Failed to upload the photo: ${upload.message}`, 502);
    }

    // The limit is checked again in the same write, in case two uploads ran at once
    const updated = await VendorProduct.findOneAndUpdate(
      {
        _id: id,
        vendorId: session.vendorId,
        isActive: true,
        [`images.${MAX_PRODUCT_IMAGES - 1}`]: { $exists: false },
      },
      { $push: { images: { url: upload.image.url, publicId: upload.image.publicId } } },
      { new: true, lean: true }
    );
    if (!updated) return errorResponse(`A product can have at most ${MAX_PRODUCT_IMAGES} photos. Remove one first.`, 409);

    return successResponse(toProductJson(updated), "Photo added", 201);
  } catch (error) {
    logger.error("POST /api/vendor/products/[id]/images error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to add the photo", 500, error);
  }
}
