import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { invalidIdError, pageParams, requireVendor } from "@/lib/auth/vendorSession";
import { StockMovement } from "@/lib/models/Xsite/StockMovement";
import { VendorProduct } from "@/lib/models/Xsite/VendorProduct";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

/**
 * GET /api/vendor/stock/movements?productId=&page=&limit=
 * One product's stock history, newest first (Xsite-Vendor-Plan.md, step 10).
 * Works for deleted products too, so their history can still be read.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- lean documents
const toMovementJson = (m: any) => ({
  _id: String(m._id),
  type: m.type,
  qty: m.qty,
  balanceAfter: m.balanceAfter,
  reservedAfter: m.reservedAfter,
  refOrderId: m.refOrderId ? String(m.refOrderId) : null,
  unitCost: typeof m.unitCost === "number" ? m.unitCost : null,
  note: m.note ?? null,
  at: m.at,
});

export async function GET(req: NextRequest) {
  const session = await requireVendor(req);
  if (session instanceof Response) return session;

  const params = req.nextUrl.searchParams;
  const productId = params.get("productId");
  const bad = invalidIdError(productId);
  if (bad) return bad;
  const { page, limit, skip } = pageParams(params, 30, 100);

  try {
    await connect();
    const owned = await VendorProduct.exists({ _id: productId, vendorId: session.vendorId });
    if (!owned) return errorResponse("Product not found", 404);

    const filter = { vendorId: session.vendorId, productId };
    const [movements, total] = await Promise.all([
      StockMovement.find(filter).sort({ at: -1, _id: -1 }).skip(skip).limit(limit).lean(),
      StockMovement.countDocuments(filter),
    ]);

    return successResponse(
      { movements: movements.map(toMovementJson), page, limit, total, hasMore: skip + movements.length < total },
      "Stock history"
    );
  } catch (error) {
    logger.error("GET /api/vendor/stock/movements error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to load stock history", 500, error);
  }
}
