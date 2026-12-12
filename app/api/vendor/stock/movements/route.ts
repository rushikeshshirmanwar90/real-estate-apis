import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { requireVendor } from "@/lib/auth/vendor";
import { StockMovement } from "@/lib/models/Xsite/StockMovement";
import { VendorProduct } from "@/lib/models/Xsite/VendorProduct";
import { MOVEMENT_TYPES } from "@/lib/services/vendorStock";
import { toMovementRow, type MovementSource } from "@/lib/services/vendorMovements";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";
import { isValidObjectId } from "@/lib/utils/validation";

/**
 * GET /api/vendor/stock/movements?productId=&type=&page=&limit=
 * (Xsite-Vendor-Plan.md step 10) Stock history, newest first: one product's
 * (productId) or the whole shop's. Only the calling vendor's movements.
 */
export async function GET(req: NextRequest) {
  const session = await requireVendor(req);
  if (session instanceof Response) return session;

  try {
    const { searchParams } = new URL(req.url);
    const page = Math.max(1, Math.floor(Number(searchParams.get("page")) || 1));
    const limit = Math.min(100, Math.max(1, Math.floor(Number(searchParams.get("limit")) || 30)));

    const filter: Record<string, unknown> = { vendorId: session.vendorId };
    const productId = searchParams.get("productId");
    await connect();
    if (productId) {
      if (!isValidObjectId(productId)) return errorResponse("Product not found", 404);
      // Removed products keep their history, so isActive isn't required here
      const mine = await VendorProduct.exists({ _id: productId, vendorId: session.vendorId });
      if (!mine) return errorResponse("Product not found", 404);
      filter.productId = productId;
    }
    const type = searchParams.get("type");
    if (type && (MOVEMENT_TYPES as string[]).includes(type)) filter.type = type;

    const [rows, total] = await Promise.all([
      StockMovement.find(filter).sort({ at: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      StockMovement.countDocuments(filter),
    ]);
    const movements = rows as unknown as MovementSource[];

    // Product names for the shop-wide list
    const ids = Array.from(new Set(movements.map((m) => String(m.productId))));
    const products = (await VendorProduct.find({ _id: { $in: ids }, vendorId: session.vendorId })
      .select("name unit")
      .lean()) as unknown as { _id: unknown; name: string; unit: string }[];
    const byId = new Map(products.map((p) => [String(p._id), p]));

    return successResponse(
      {
        movements: movements.map((m) => toMovementRow(m, byId.get(String(m.productId)) ?? null)),
        total,
        page,
        limit,
      },
      "Stock history"
    );
  } catch (error) {
    logger.error("GET /api/vendor/stock/movements error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to load the stock history", 500, error);
  }
}
