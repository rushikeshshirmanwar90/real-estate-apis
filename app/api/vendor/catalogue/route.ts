import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { requireVendor } from "@/lib/auth/vendor";
import { VendorProduct } from "@/lib/models/Xsite/VendorProduct";
import { searchFullCatalogue } from "@/lib/services/catalogue";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

/**
 * GET /api/vendor/catalogue?category=&subcategory=&q=&page=&limit=
 * (Xsite-Vendor-Plan.md step 9) The Xsite materials master list, for the vendor's
 * "Add from catalogue" screen: browse by category and subcategory or search
 * ("12 mm tmt", "saria", "opc 53"). Common items come first.
 *
 * Each item says whether this shop already has it (`added`) and where it comes
 * from (`source`: "xsite" list or "shops", added by a shop); `categories` gives
 * the category → subcategory tree with counts for the browse screen.
 */
export async function GET(req: NextRequest) {
  const session = await requireVendor(req);
  if (session instanceof Response) return session;

  try {
    const { searchParams } = new URL(req.url);
    const result = await searchFullCatalogue({
      category: searchParams.get("category"),
      subcategory: searchParams.get("subcategory"),
      q: searchParams.get("q")?.slice(0, 100),
      page: Number(searchParams.get("page")) || 1,
      limit: Number(searchParams.get("limit")) || 50,
    });

    await connect();
    const skus = result.items.map((i) => i.masterSku);
    const mine = (await VendorProduct.find({ vendorId: session.vendorId, masterSku: { $in: skus }, isActive: true })
      .select("masterSku")
      .lean()) as unknown as { masterSku: string }[];
    const added = new Set(mine.map((p) => p.masterSku));

    return successResponse(
      {
        items: result.items.map((i) => ({ ...i, added: added.has(i.masterSku) })),
        total: result.total,
        page: result.page,
        limit: result.limit,
        categories: result.tree,
      },
      "Catalogue"
    );
  } catch (error) {
    logger.error("GET /api/vendor/catalogue error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to load the catalogue", 500, error);
  }
}
