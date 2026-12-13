import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { readJsonObject, requireVendor } from "@/lib/auth/vendorSession";
import { Vendor } from "@/lib/models/Xsite/Vendor";
import { addMasterItems } from "@/lib/services/vendorCatalogImport";
import { VENDOR_CATEGORIES } from "@/lib/services/vendorService";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

/**
 * POST /api/vendor/products/import-master (Xsite-Vendor-Plan.md step 11)
 * The one-tap pre-filled list: adds items from the materials master list that the
 * vendor doesn't have yet, at 0 stock, so they only fill in prices and stock.
 *
 * Body (all optional):
 *   categories  which categories; default = the shop's own categories (or all)
 *   coreOnly    true (default) = only everyday items; false = the full list
 * Items the vendor deleted before are not added back. Returns { added, skipped }.
 */

export async function POST(req: NextRequest) {
  const session = await requireVendor(req);
  if (session instanceof Response) return session;

  const body = (await readJsonObject(req)) ?? {};

  let categories: string[] | undefined;
  if (body.categories !== undefined) {
    if (!Array.isArray(body.categories) || body.categories.some((c) => !(VENDOR_CATEGORIES as readonly unknown[]).includes(c))) {
      return errorResponse("categories must be a list of the listed categories", 400);
    }
    categories = body.categories as string[];
  }
  if (body.coreOnly !== undefined && typeof body.coreOnly !== "boolean") {
    return errorResponse("coreOnly must be true or false", 400);
  }
  const coreOnly = body.coreOnly !== false;

  try {
    await connect();
    if (!categories) {
      const shop = (await Vendor.findById(session.vendorId).select("categories").lean()) as { categories?: string[] } | null;
      categories = shop?.categories?.length ? shop.categories : undefined;
    }

    const result = await addMasterItems({ vendorId: session.vendorId, categories, coreOnly, byUserId: session.loginUserId });
    logger.info("Vendor master list added", { vendorId: session.vendorId, ...result, coreOnly });
    const message =
      result.added > 0
        ? `Added ${result.added} items. Set prices and stock for the ones you sell.`
        : "You already have every item from this list.";
    return successResponse(result, message);
  } catch (error) {
    logger.error("POST /api/vendor/products/import-master error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to add the items", 500, error);
  }
}
