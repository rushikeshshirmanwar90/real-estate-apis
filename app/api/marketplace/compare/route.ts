import { NextRequest } from "next/server";
import { needsLocation, requireProjectSite, siteJson } from "@/lib/auth/builderSession";
import { compareItem, nearbyVendors } from "@/lib/services/marketplace";
import { cachedMarketplace } from "@/lib/services/marketplaceCache";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

/**
 * GET /api/marketplace/compare?projectId=&masterSku=
 * The same item (from the materials master list) at every shop that delivers to
 * this site, cheapest first, out-of-stock last (Xsite-Vendor-Plan.md step 16).
 */
export async function GET(req: NextRequest) {
  const params = req.nextUrl.searchParams;
  const ctx = await requireProjectSite(req, params.get("projectId"));
  if (ctx instanceof Response) return ctx;
  const { site } = ctx;

  const masterSku = params.get("masterSku")?.trim() ?? "";
  if (!/^[A-Za-z0-9._-]{1,60}$/.test(masterSku)) return errorResponse("masterSku is required", 400);

  try {
    const result = await cachedMarketplace("compare", { p: site.projectId, pt: site.point, s: masterSku.toUpperCase() }, async () => {
      const nearby = await nearbyVendors(site);
      return nearby.ok ? compareItem(nearby.vendors, masterSku) : null;
    });
    if (!result) return needsLocation();
    return successResponse(
      { site: siteJson(site), ...result },
      result.offers.length ? `${result.offers.length} shop${result.offers.length === 1 ? "" : "s"} sell this` : "No shop near this site sells this yet"
    );
  } catch (error) {
    logger.error("GET /api/marketplace/compare error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to compare prices", 500, error);
  }
}
