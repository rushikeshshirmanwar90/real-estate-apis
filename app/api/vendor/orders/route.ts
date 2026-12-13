import { NextRequest } from "next/server";
import { Types } from "mongoose";
import { serviceErrorResponse } from "@/lib/auth/builderSession";
import { pageParams, requireVendor } from "@/lib/auth/vendorSession";
import connect from "@/lib/db";
import { MaterialOrder, VENDOR_VISIBLE_STATUSES } from "@/lib/models/Xsite/MaterialOrder";
import { listOrders, namesFor, statusFilter, VENDOR_STATUS_GROUPS, vendorOrderJson } from "@/lib/services/orderService";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

/**
 * GET /api/vendor/orders?status=&page=&limit= — the shop's orders (Xsite-Vendor-Plan.md
 * step 18). status: new | active | done, or a single status. Staff requests waiting
 * for a builder admin's approval are never shown. Also returns counts per group,
 * for the tab badge and the New / Active / Done tabs (step 22).
 */
export async function GET(req: NextRequest) {
  const session = await requireVendor(req);
  if (session instanceof Response) return session;
  const params = req.nextUrl.searchParams;
  const statuses = statusFilter(params.get("status"), VENDOR_STATUS_GROUPS, VENDOR_VISIBLE_STATUSES);
  if (statuses && "ok" in statuses) return serviceErrorResponse(statuses);
  const vendorId = new Types.ObjectId(session.vendorId);
  const filter = { vendorId, status: { $in: statuses ?? VENDOR_VISIBLE_STATUSES } };
  const { page, limit } = pageParams(params, 20, 50);

  try {
    await connect();
    const [result, grouped] = await Promise.all([
      listOrders(filter, page, limit),
      MaterialOrder.aggregate([{ $match: { vendorId, status: { $in: VENDOR_VISIBLE_STATUSES } } }, { $group: { _id: "$status", n: { $sum: 1 } } }]),
    ]);
    const byStatus = Object.fromEntries((grouped as { _id: string; n: number }[]).map((g) => [g._id, g.n]));
    const counts = Object.fromEntries(
      Object.entries(VENDOR_STATUS_GROUPS).map(([group, list]) => [group, list.reduce((sum, s) => sum + (byStatus[s] ?? 0), 0)])
    );
    const names = await namesFor(result.orders);
    return successResponse({ ...result, counts, orders: result.orders.map((o) => vendorOrderJson(o, names)) }, "Orders");
  } catch (error) {
    logger.error("GET /api/vendor/orders error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to load orders", 500, error);
  }
}
