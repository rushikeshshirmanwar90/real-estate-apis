import { NextRequest } from "next/server";
import { needsLocation, requireProjectSite, siteJson } from "@/lib/auth/builderSession";
import { pageParams } from "@/lib/auth/vendorSession";
import { nearbyVendors, searchProducts } from "@/lib/services/marketplace";
import { cachedMarketplace } from "@/lib/services/marketplaceCache";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

/**
 * GET /api/marketplace/products?projectId=&q=&category=&vendorId=&page=&limit=
 * Products of the shops that deliver to this site (Xsite-Vendor-Plan.md step 16):
 * in stock first, then favourite shops, then nearest, then cheapest. Shows the
 * price with GST and only In stock / Low / Out (plan Q6), never the quantity.
 * Products without a price, and products of shops not connected with the builder
 * yet, are left out: they can't be ordered.
 */
export async function GET(req: NextRequest) {
  const params = req.nextUrl.searchParams;
  const ctx = await requireProjectSite(req, params.get("projectId"));
  if (ctx instanceof Response) return ctx;
  const { site } = ctx;

  const q = params.get("q")?.trim().slice(0, 100) || null;
  const category = params.get("category")?.trim().slice(0, 80) || null;
  const vendorId = params.get("vendorId")?.trim() || null;
  if (vendorId && !/^[a-f0-9]{24}$/i.test(vendorId)) return errorResponse("Shop not found", 404);
  const { page, limit } = pageParams(params, 20, 50);

  try {
    const result = await cachedMarketplace(
      "products",
      { p: site.projectId, pt: site.point, q, c: category, v: vendorId, page, limit },
      async () => {
        // Category narrows the products, not the shops: a shop can stock items outside its listed categories
        const nearby = await nearbyVendors(site);
        if (!nearby.ok) return null;
        if (vendorId && !nearby.vendors.some((v) => v.vendorId === vendorId)) return { notNearby: true as const };
        return { matchedBy: nearby.matchedBy, ...(await searchProducts(nearby.vendors, { q, category, vendorId, page, limit })) };
      }
    );
    if (!result) return needsLocation();
    if ("notNearby" in result) return errorResponse("This shop doesn't deliver to this site", 404);
    return successResponse({ site: siteJson(site), ...result }, "Products");
  } catch (error) {
    logger.error("GET /api/marketplace/products error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to search products", 500, error);
  }
}
