import { NextRequest } from "next/server";
import { Types } from "mongoose";
import connect from "@/lib/db";
import { requireVendor } from "@/lib/auth/vendorSession";
import { MaterialOrder, VENDOR_VISIBLE_STATUSES } from "@/lib/models/Xsite/MaterialOrder";
import { VendorLink } from "@/lib/models/Xsite/VendorLink";
import { VendorProduct, type StockStatus } from "@/lib/models/Xsite/VendorProduct";
import { OPEN_REQUEST } from "@/lib/services/vendorConnection";
import { namesFor, vendorOrderJson } from "@/lib/services/orderService";
import { toProductJson } from "@/lib/services/vendorProductInput";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

/**
 * GET /api/vendor/me/summary — the vendor Home screen (Xsite-Vendor-Plan.md step 13).
 *
 * stock          how many products, and how many are available / low / out / have no price
 * lowStockItems  up to 8 products that are out or low, out first
 * orders         new orders, orders to dispatch (accepted or packed), this month's
 *                sales (paise: orders placed this month, less rejected or cancelled),
 *                and the 5 newest orders (step 18)
 * requests       builders waiting for the shop to accept their request to connect
 */

const LOW_STOCK_LIMIT = 8;

export async function GET(req: NextRequest) {
  const session = await requireVendor(req);
  if (session instanceof Response) return session;

  try {
    await connect();
    const vendorId = new Types.ObjectId(session.vendorId);
    const live = { vendorId, isActive: true };

    const monthStart = new Date();
    monthStart.setDate(1);
    monthStart.setHours(0, 0, 0, 0);
    const [statusRows, unpriced, lowItems, newOrders, toDispatch, monthOrders, recent, requests] = await Promise.all([
      VendorProduct.aggregate([{ $match: live }, { $group: { _id: "$status", n: { $sum: 1 } } }]),
      VendorProduct.countDocuments({ ...live, "price.amount": null }),
      Promise.all([
        VendorProduct.find({ ...live, status: "out" }).sort({ updatedAt: -1, _id: 1 }).limit(LOW_STOCK_LIMIT).lean(),
        VendorProduct.find({ ...live, status: "low" }).sort({ updatedAt: -1, _id: 1 }).limit(LOW_STOCK_LIMIT).lean(),
      ]),
      MaterialOrder.countDocuments({ vendorId, status: "placed" }),
      MaterialOrder.countDocuments({ vendorId, status: { $in: ["accepted", "packed"] } }),
      MaterialOrder.find({ vendorId, createdAt: { $gte: monthStart }, status: { $nin: ["requested", "rejected", "cancelled"] } })
        .select("totals.grand")
        .lean(),
      MaterialOrder.find({ vendorId, status: { $in: VENDOR_VISIBLE_STATUSES } }).sort({ createdAt: -1 }).limit(5).lean(),
      VendorLink.countDocuments({ vendorId, blockedByVendor: { $ne: true }, ...OPEN_REQUEST }),
    ]);
    const monthSales = (monthOrders as unknown as { totals?: { grand?: number } }[]).reduce((sum, o) => sum + (o.totals?.grand ?? 0), 0);
    const names = await namesFor(recent as never[]);

    const byStatus: Record<StockStatus, number> = { available: 0, low: 0, out: 0 };
    for (const row of statusRows as { _id: StockStatus; n: number }[]) {
      if (row._id in byStatus) byStatus[row._id] = row.n;
    }
    const products = byStatus.available + byStatus.low + byStatus.out;

    return successResponse(
      {
        stock: { products, ...byStatus, unpriced },
        lowStockItems: [...lowItems[0], ...lowItems[1]].slice(0, LOW_STOCK_LIMIT).map(toProductJson),
        orders: { new: newOrders, toDispatch, monthSales, recent: (recent as never[]).map((o) => vendorOrderJson(o, names)) },
        ordersEnabled: true,
        requests,
      },
      "Shop summary"
    );
  } catch (error) {
    logger.error("GET /api/vendor/me/summary error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to load your shop summary", 500, error);
  }
}
