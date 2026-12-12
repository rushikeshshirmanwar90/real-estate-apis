import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { canAccessClient } from "@/lib/auth/session";
import { requireLinkCaller } from "@/lib/auth/vendor";
import { MAX_CREDIT_DAYS, MAX_CREDIT_LIMIT, VendorLink } from "@/lib/models/Xsite/VendorLink";
import { customerRows, supplierRows, type LeanLink } from "@/lib/services/vendorLinkRows";
import { fieldErrorResponse } from "@/lib/services/vendorInput";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";
import { isValidObjectId } from "@/lib/utils/validation";

/**
 * PATCH /api/vendor/links/[id] (Xsite-Vendor-Plan.md step 14)
 *
 * - A builder (company owner only): { isFavourite?, blocked? }. A blocked shop
 *   can't receive their orders.
 * - A shop: { creditLimit? (paise), creditDays?, blocked? }. A blocked builder
 *   can't order from the shop. Credit needs both a limit and days, or neither.
 *
 * Each side has its own block and can only undo its own. Returns the row as that
 * side sees it in its list.
 */

type Ctx = { params: Promise<{ id: string }> };
const NOT_FOUND = "Not found";

const has = (body: object, key: string) => Object.prototype.hasOwnProperty.call(body, key);

const wholeNumber = (value: unknown, max: number) =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max;

export async function PATCH(req: NextRequest, { params }: Ctx) {
  const caller = await requireLinkCaller(req);
  if (caller instanceof Response) return caller;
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
    const link = await VendorLink.findById(id);
    // Someone else's link looks the same as a missing one
    if (!link) return errorResponse(NOT_FOUND, 404);

    if (caller.side === "vendor") {
      if (String(link.vendorId) !== caller.vendorId) return errorResponse(NOT_FOUND, 404);

      const keys = ["creditLimit", "creditDays", "blocked"].filter((k) => has(body, k));
      if (!keys.length) return errorResponse("Nothing to change", 400);
      if (has(body, "creditLimit")) {
        if (!wholeNumber(body.creditLimit, MAX_CREDIT_LIMIT)) {
          return fieldErrorResponse("creditLimit", "Credit limit must be a whole amount in paise, from ₹0 to ₹1,00,00,000");
        }
        link.creditLimit = body.creditLimit as number;
      }
      if (has(body, "creditDays")) {
        if (!wholeNumber(body.creditDays, MAX_CREDIT_DAYS)) {
          return fieldErrorResponse("creditDays", `Credit days must be a whole number from 0 to ${MAX_CREDIT_DAYS}`);
        }
        link.creditDays = body.creditDays as number;
      }
      if (link.creditLimit > 0 && link.creditDays === 0) {
        return fieldErrorResponse("creditDays", "Set how many days they get to pay, or make the credit limit 0");
      }
      if (link.creditDays > 0 && link.creditLimit === 0) {
        return fieldErrorResponse("creditLimit", "Set a credit limit, or make the days 0");
      }
      if (has(body, "blocked")) {
        if (typeof body.blocked !== "boolean") return fieldErrorResponse("blocked", "blocked must be true or false");
        link.blockedByVendor = body.blocked;
      }

      await link.save();
      logger.info("Vendor updated customer link", { vendorId: caller.vendorId, linkId: id, fields: keys });
      const [row] = await customerRows([link.toObject() as unknown as LeanLink]);
      return successResponse(row ?? null, "Saved");
    }

    // Builder: only for a company they belong to; only the owner may change it
    if (!canAccessClient(caller.session, link.clientId)) return errorResponse(NOT_FOUND, 404);
    if (!caller.canManage) return errorResponse("Only the company owner can change suppliers", 403);

    const keys = ["isFavourite", "blocked"].filter((k) => has(body, k));
    if (!keys.length) return errorResponse("Nothing to change", 400);
    if (has(body, "isFavourite")) {
      if (typeof body.isFavourite !== "boolean") return fieldErrorResponse("isFavourite", "isFavourite must be true or false");
      link.isFavourite = body.isFavourite;
    }
    if (has(body, "blocked")) {
      if (typeof body.blocked !== "boolean") return fieldErrorResponse("blocked", "blocked must be true or false");
      link.blockedByClient = body.blocked;
      // A blocked shop can't stay a favourite
      if (body.blocked) link.isFavourite = false;
    }
    if (link.blockedByClient && link.isFavourite) {
      return fieldErrorResponse("isFavourite", "Unblock this shop before making it a favourite");
    }

    await link.save();
    logger.info("Builder updated supplier link", { clientId: String(link.clientId), linkId: id, fields: keys });
    const [row] = await supplierRows([link.toObject() as unknown as LeanLink]);
    return successResponse(row ?? null, "Saved");
  } catch (error) {
    logger.error("Failed to update vendor link", { linkId: id, side: caller.side, error: String(error) });
    return errorResponse("Couldn't save. Please try again.", 500, error);
  }
}
