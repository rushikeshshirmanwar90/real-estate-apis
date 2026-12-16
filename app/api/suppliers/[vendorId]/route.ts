import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { requireCompany } from "@/lib/auth/builderSession";
import { invalidIdError, readJsonObject } from "@/lib/auth/vendorSession";
import { setClientPreferences } from "@/lib/services/vendorLinks";
import { catchUpSitePayments, supplierAccount } from "@/lib/services/vendorPayments";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

/**
 * GET /api/suppliers/[vendorId]?clientId= — one shop's account for a builder company:
 * contact and UPI, what was billed, paid and is still owed, its orders and payments.
 * Any account of the company may read it.
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ vendorId: string }> }) {
  const { vendorId } = await params;
  const session = await requireCompany(req, req.nextUrl.searchParams.get("clientId"));
  if (session instanceof Response) return session;
  const bad = invalidIdError(vendorId, "Shop");
  if (bad) return bad;

  try {
    await connect();
    // Payments made on the site's material page reach the shop's orders first (idempotent)
    await catchUpSitePayments({ clientId: session.clientId, vendorId });
    const account = await supplierAccount(session.clientId, vendorId);
    if (!account) return errorResponse("Shop not found", 404);
    return successResponse(account, "Shop account");
  } catch (error) {
    logger.error("GET /api/suppliers/[vendorId] error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to load this shop", 500, error);
  }
}

/**
 * PATCH /api/suppliers/[vendorId]  { clientId, isFavourite?, blocked? }
 * A builder favourites or blocks a shop (Xsite-Vendor-Plan.md step 14). Blocking
 * hides the shop from search and stops orders to it. Owner and admins only.
 */
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ vendorId: string }> }) {
  const { vendorId } = await params;
  const body = await readJsonObject(req);
  if (!body) return errorResponse("Send the change as a JSON object", 400);

  const session = await requireCompany(req, body.clientId, { manage: true });
  if (session instanceof Response) return session;
  const bad = invalidIdError(vendorId, "Shop");
  if (bad) return bad;

  for (const key of ["isFavourite", "blocked"] as const) {
    if (body[key] !== undefined && typeof body[key] !== "boolean") return errorResponse(`${key} must be true or false`, 400);
  }

  try {
    await connect();
    const result = await setClientPreferences({
      clientId: session.clientId,
      vendorId,
      isFavourite: body.isFavourite as boolean | undefined,
      blocked: body.blocked as boolean | undefined,
    });
    if (!result.ok) return errorResponse(result.message, result.status);
    const { link } = result;
    logger.info("Supplier preference changed", { clientId: session.clientId, vendorId, isFavourite: link.isFavourite, blocked: link.blockedByClient });
    return successResponse(
      { vendorId, isFavourite: !!link.isFavourite, blocked: !!link.blockedByClient },
      link.blockedByClient ? "Shop blocked" : link.isFavourite ? "Saved to favourites" : "Saved"
    );
  } catch (error) {
    logger.error("PATCH /api/suppliers/[vendorId] error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to save", 500, error);
  }
}
