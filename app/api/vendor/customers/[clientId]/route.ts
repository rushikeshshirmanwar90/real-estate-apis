import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { invalidIdError, requireVendor } from "@/lib/auth/vendorSession";
import { catchUpSitePayments, customerAccount } from "@/lib/services/vendorPayments";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

/**
 * GET /api/vendor/customers/[clientId] — one builder's account with the shop:
 * contact, credit terms, totals, what they owe, every order with its dates
 * (ordered, needed by, accepted, packed, dispatched, delivered, received,
 * rejected / cancelled) and the payments recorded. 404 for a builder who isn't
 * one of the shop's customers.
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ clientId: string }> }) {
  const session = await requireVendor(req);
  if (session instanceof Response) return session;
  const { clientId } = await params;
  const bad = invalidIdError(clientId, "Customer");
  if (bad) return bad;

  try {
    await connect();
    // Payments made on the site's material page reach the shop's orders first (idempotent)
    await catchUpSitePayments({ vendorId: session.vendorId, clientId });
    const account = await customerAccount(session.vendorId, clientId);
    if (!account) return errorResponse("Customer not found", 404);
    return successResponse(account, "Customer");
  } catch (error) {
    logger.error("GET /api/vendor/customers/[clientId] error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to load this customer", 500, error);
  }
}
