import { NextRequest } from "next/server";
import { authErrorResponse } from "@/lib/auth/session";
import { getCompanyManagerSession } from "@/lib/auth/companyOwner";
import { uploadImage } from "@/lib/services/imageUpload";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

// POST /api/portal/upload  (multipart: file=<image>, kind=logo|project)
// Uploads an image for the owner portal and returns its URL. Nothing is saved
// on the company or project until the portal submits its form, so the owner
// can preview the image and discard the change.

// SVG is left out: it can carry scripts
const ALLOWED_MIME_TYPES = ["image/png", "image/jpeg", "image/jpg", "image/webp"];

const KINDS: Record<string, { folder: string; maxBytes: number }> = {
  logo: { folder: process.env.CLOUDINARY_LOGO_FOLDER || "company-logos", maxBytes: 5 * 1024 * 1024 },
  project: { folder: process.env.CLOUDINARY_PROJECT_FOLDER || "project-images", maxBytes: 10 * 1024 * 1024 },
};

export const POST = async (req: NextRequest) => {
  let session;
  try {
    session = await getCompanyManagerSession(req);
  } catch (error) {
    return authErrorResponse(error);
  }

  try {
    if (!(req.headers.get("content-type") || "").includes("multipart/form-data")) {
      return errorResponse("Send the image as multipart/form-data with a 'file' field", 400);
    }

    const form = await req.formData();
    const kind = KINDS[String(form.get("kind") || "logo")];
    if (!kind) {
      return errorResponse("kind must be 'logo' or 'project'", 400);
    }

    const file = form.get("file");
    if (!file || typeof file === "string") {
      return errorResponse("A 'file' field with the image is required", 400);
    }

    const mimeType = (file.type || "").toLowerCase();
    if (!ALLOWED_MIME_TYPES.includes(mimeType)) {
      return errorResponse("Image must be a PNG, JPG or WebP file", 415);
    }
    if (file.size > kind.maxBytes) {
      return errorResponse(`Image is too large. Maximum size is ${kind.maxBytes / (1024 * 1024)} MB`, 413);
    }

    const result = await uploadImage({
      buffer: Buffer.from(await file.arrayBuffer()),
      mimeType,
      fileName: file.name || "image",
      folder: kind.folder,
    });

    if (!result.ok) {
      logger.error("Portal image upload failed", { clientId: session.clientId, message: result.message });
      return errorResponse(`Failed to upload image: ${result.message}`, 502);
    }

    logger.info("Portal image uploaded", { clientId: session.clientId, folder: kind.folder, bytes: result.image.bytes });
    return successResponse(result.image, "Image uploaded", 201);
  } catch (error) {
    logger.error("POST /portal/upload error", error);
    return errorResponse("Failed to upload image", 500);
  }
};
