import { NextRequest } from "next/server";
import { invalidIdError, requireVendor } from "@/lib/auth/vendorSession";
import connect from "@/lib/db";
import { MaterialOrder } from "@/lib/models/Xsite/MaterialOrder";
import { uploadImage } from "@/lib/services/imageUpload";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

/**
 * POST /api/vendor/orders/[id]/photo — uploads a delivery photo (multipart "file")
 * and returns { url, publicId } to send with the "deliver" action (plan step 18).
 * Only for this shop's orders that are on the way.
 */
const ALLOWED = ["image/png", "image/jpeg", "image/jpg", "image/webp"];
const MAX_BYTES = 8 * 1024 * 1024;
const FOLDER = process.env.CLOUDINARY_VENDOR_DELIVERY_FOLDER || "vendor-deliveries";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await requireVendor(req);
  if (session instanceof Response) return session;
  const { id } = await params;
  const bad = invalidIdError(id, "Order");
  if (bad) return bad;

  try {
    if (!(req.headers.get("content-type") || "").includes("multipart/form-data")) {
      return errorResponse("Send the photo as multipart/form-data with a 'file' field", 400);
    }
    await connect();
    const order = await MaterialOrder.exists({ _id: id, vendorId: session.vendorId, status: "dispatched" });
    if (!order) return errorResponse("Photos can be added once the order is on the way", 409);

    const form = await req.formData();
    const file = form.get("file");
    if (!file || typeof file === "string") return errorResponse("A 'file' field with the photo is required", 400);
    const mimeType = (file.type || "").toLowerCase();
    if (!ALLOWED.includes(mimeType)) return errorResponse("Only PNG, JPEG or WebP photos are allowed", 400);
    if (file.size > MAX_BYTES) return errorResponse("Photo is too large. Maximum size is 8 MB", 413);

    const upload = await uploadImage({ buffer: Buffer.from(await file.arrayBuffer()), mimeType, fileName: file.name || "delivery", folder: FOLDER });
    if (!upload.ok) return errorResponse(upload.message, 502);
    return successResponse({ url: upload.image.url, publicId: upload.image.publicId ?? null }, "Photo uploaded", 201);
  } catch (error) {
    logger.error("POST /api/vendor/orders/[id]/photo error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to upload the photo", 500, error);
  }
}
