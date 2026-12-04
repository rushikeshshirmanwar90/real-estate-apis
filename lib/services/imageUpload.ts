// Uploads an image to the Cloudinary account/preset already used by the admin
// dashboards and /api/material/bill-upload, so no new storage config is needed.

const CLOUD_NAME = process.env.CLOUDINARY_CLOUD_NAME || "dlcq8i2sc";
const UPLOAD_PRESET = process.env.CLOUDINARY_UPLOAD_PRESET || "realEstate";

export interface UploadedImage {
  url: string;
  publicId?: string;
  width?: number;
  height?: number;
  bytes: number;
}

export type UploadResult =
  | { ok: true; image: UploadedImage }
  | { ok: false; message: string };

type CloudinaryUploadResult = {
  secure_url?: string;
  url?: string;
  public_id?: string;
  width?: number;
  height?: number;
  bytes?: number;
  error?: { message?: string };
};

export const uploadImage = async ({
  buffer,
  mimeType,
  fileName,
  folder,
}: {
  buffer: Buffer;
  mimeType: string;
  fileName: string;
  folder: string;
}): Promise<UploadResult> => {
  // Unsigned upload with a preset, so no API secret is needed on the server
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(buffer)], { type: mimeType }), fileName);
  form.append("upload_preset", UPLOAD_PRESET);
  form.append("folder", folder);

  const res = await fetch(`https://api.cloudinary.com/v1_1/${CLOUD_NAME}/image/upload`, {
    method: "POST",
    body: form,
  });
  const result = (await res.json().catch(() => null)) as CloudinaryUploadResult | null;

  if (!res.ok || !result || (!result.secure_url && !result.url)) {
    return { ok: false, message: result?.error?.message || "Image host rejected the upload" };
  }

  return {
    ok: true,
    image: {
      url: result.secure_url || result.url!,
      publicId: result.public_id,
      width: result.width,
      height: result.height,
      bytes: result.bytes ?? buffer.length,
    },
  };
};
