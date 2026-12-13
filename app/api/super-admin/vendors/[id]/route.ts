import { NextRequest } from "next/server";
import { authErrorResponse, getSession, superAdminOnlyError } from "@/lib/auth/session";
import { setVendorSuspension } from "@/lib/services/vendorAdmin";
import { clearVendorReports } from "@/lib/services/vendorTrust";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";
import { isValidObjectId, sanitizeInput } from "@/lib/utils/validation";

/**
 * PATCH /api/super-admin/vendors/[id]  { action: "suspend" | "reactivate" | "clear_reports", reason }
 * (Xsite-Vendor-Plan.md step 7) Super-admin only.
 *
 * suspend:    reason required. The shop is hidden from builders, the vendor is
 *             signed out everywhere and can't log in, and is emailed the reason.
 * reactivate: the vendor can log in again and goes straight back to live if the
 *             email and GSTIN are still valid; emailed either way.
 * clear_reports: (step 25) the reports were checked and found unfounded: a shop
 *             hidden after 3 reports shows to builders again, and only new
 *             reports count toward hiding it next time.
 */
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  let session;
  try {
    session = await getSession(req, ["superadmin"]);
  } catch (error) {
    return authErrorResponse(error);
  }
  const denied = superAdminOnlyError(session);
  if (denied) return denied;

  const { id } = await params;
  if (!id || !isValidObjectId(id)) return errorResponse("A valid vendor id is required", 400);

  let body: { action?: unknown; reason?: unknown };
  try {
    body = await req.json();
  } catch {
    return errorResponse("Invalid request body", 400);
  }

  const action = body?.action;
  if (action === "clear_reports") {
    try {
      const vendor = await clearVendorReports(id);
      if (!vendor) return errorResponse("Vendor not found", 404);
      logger.info("Vendor reports cleared by super-admin", { vendorId: id });
      return successResponse({ _id: id, reportHold: false }, "Reports cleared. The shop shows to builders again.");
    } catch (error) {
      return errorResponse("Failed to clear the reports", 500, error);
    }
  }
  if (action !== "suspend" && action !== "reactivate") {
    return errorResponse('action must be "suspend", "reactivate" or "clear_reports"', 400);
  }
  const reason = typeof body.reason === "string" ? sanitizeInput(body.reason).replace(/\s+/g, " ").slice(0, 500) : "";
  if (action === "suspend" && reason.length < 3) {
    return errorResponse("Give a reason for the suspension. The vendor sees it.", 400);
  }

  try {
    const result = await setVendorSuspension(id, action, reason || undefined);
    if (!result.ok) return errorResponse(result.message, result.status);
    return successResponse(result.vendor, result.message);
  } catch (error) {
    logger.error("PATCH /api/super-admin/vendors/[id] error", { id, action, error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to update the vendor", 500, error);
  }
}
