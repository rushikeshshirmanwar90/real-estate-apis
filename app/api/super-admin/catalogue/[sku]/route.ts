import { NextRequest, NextResponse } from "next/server";
import { authErrorResponse, getSession, superAdminOnlyError } from "@/lib/auth/session";
import { updateShopItem } from "@/lib/services/catalogueAdmin";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

/**
 * PATCH /api/super-admin/catalogue/[sku]
 *   { action?: "hide" | "show", name?, category?, subcategory?, brand?, grade?, size?, gstRate?, hsn? }
 * Corrects or hides a product a shop added to the catalogue. Corrections reach
 * every shop selling it; hiding keeps existing shop products but stops new adds.
 * Super-admin only.
 */
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ sku: string }> }) {
  let session;
  try {
    session = await getSession(req, ["superadmin"]);
  } catch (error) {
    return authErrorResponse(error);
  }
  const denied = superAdminOnlyError(session);
  if (denied) return denied;

  const { sku } = await params;
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return errorResponse("Invalid request body", 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return errorResponse("Invalid request body", 400);

  try {
    const result = await updateShopItem(decodeURIComponent(sku), body);
    if (!result.ok) {
      return NextResponse.json({ success: false, message: result.message, ...(result.field ? { field: result.field } : {}) }, { status: result.status });
    }
    logger.info("Super-admin updated a shop catalogue product", { sku, fields: Object.keys(body) });
    return successResponse(result.item, result.message);
  } catch (error) {
    logger.error("PATCH /api/super-admin/catalogue/[sku] error", { sku, error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to update the catalogue product", 500, error);
  }
}
