import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { pageParams, requireVendor } from "@/lib/auth/vendorSession";
import { VendorProduct } from "@/lib/models/Xsite/VendorProduct";
import { searchMaster } from "@/lib/services/materialsMaster";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

/**
 * GET /api/vendor/master-items?q=&category=&hideAdded=1&page=&limit=
 * Searches the materials master list, so "Add product" can start from a known
 * item (Xsite-Vendor-Plan.md step 12). Each item says whether it is already in
 * this vendor's list (inList) and, if so, its productId. hideAdded=1 leaves out
 * the items the vendor already has, before paging, so "Add product" only offers
 * what can still be added.
 */

export async function GET(req: NextRequest) {
  const session = await requireVendor(req);
  if (session instanceof Response) return session;

  const params = req.nextUrl.searchParams;
  const { page, limit, skip } = pageParams(params, 30, 100);
  const q = (params.get("q") ?? "").slice(0, 80);
  const category = params.get("category") ?? undefined;
  const hideAdded = params.get("hideAdded") === "1" || params.get("hideAdded") === "true";

  try {
    let matches = searchMaster({ q, category });
    await connect();
    if (hideAdded) {
      const have = (await VendorProduct.find({ vendorId: session.vendorId, isActive: true, masterSku: { $exists: true } })
        .select("masterSku")
        .lean()) as unknown as { masterSku?: string }[];
      const skus = new Set(have.map((p) => p.masterSku));
      matches = matches.filter((item) => !skus.has(item.masterSku));
    }
    const slice = matches.slice(skip, skip + limit);

    const mine = (await VendorProduct.find({
      vendorId: session.vendorId,
      isActive: true,
      masterSku: { $in: slice.map((i) => i.masterSku) },
    })
      .select("_id masterSku")
      .lean()) as unknown as { _id: unknown; masterSku: string }[];
    const inList = new Map(mine.map((p) => [p.masterSku, String(p._id)]));

    return successResponse(
      {
        items: slice.map((item) => ({
          ...item,
          inList: inList.has(item.masterSku),
          productId: inList.get(item.masterSku) ?? null,
        })),
        page,
        limit,
        total: matches.length,
        hasMore: skip + slice.length < matches.length,
      },
      "Master items"
    );
  } catch (error) {
    logger.error("GET /api/vendor/master-items error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to search the item list", 500, error);
  }
}
