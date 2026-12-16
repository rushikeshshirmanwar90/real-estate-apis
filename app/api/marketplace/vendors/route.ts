import { NextRequest } from "next/server";
import { needsLocation, requireProjectSite, siteJson } from "@/lib/auth/builderSession";
import { nearbyVendors } from "@/lib/services/marketplace";
import { cachedMarketplace } from "@/lib/services/marketplaceCache";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

/**
 * GET /api/marketplace/vendors?projectId=&category=
 * Live shops that deliver to this project's site (Xsite-Vendor-Plan.md step 16):
 * connected shops first, then favourites, then nearest; each says whether the
 * builder is connected (only connected shops take orders). Shops blocked by either
 * side never appear.
 * Without a pinned site it matches shops in the project's city (matchedBy "city");
 * with neither, 409 { code: "needs_location" } so the app asks to pin the site.
 */
export async function GET(req: NextRequest) {
  const params = req.nextUrl.searchParams;
  const ctx = await requireProjectSite(req, params.get("projectId"));
  if (ctx instanceof Response) return ctx;
  const { site } = ctx;
  const category = params.get("category")?.trim().slice(0, 80) || null;

  try {
    const result = await cachedMarketplace("vendors", { p: site.projectId, pt: site.point, c: category }, () =>
      nearbyVendors(site, { category })
    );
    if (!result.ok) return needsLocation();
    return successResponse(
      { site: siteJson(site), matchedBy: result.matchedBy, vendors: result.vendors },
      `${result.vendors.length} shop${result.vendors.length === 1 ? "" : "s"} deliver to ${site.name}`
    );
  } catch (error) {
    logger.error("GET /api/marketplace/vendors error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to find shops near the site", 500, error);
  }
}
