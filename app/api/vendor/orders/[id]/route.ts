import { NextRequest } from "next/server";
import { invalidIdError, requireVendor } from "@/lib/auth/vendorSession";
import connect from "@/lib/db";
import { MaterialOrder, VENDOR_VISIBLE_STATUSES } from "@/lib/models/Xsite/MaterialOrder";
import { namesFor, vendorOrderJson } from "@/lib/services/orderService";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

/** GET /api/vendor/orders/[id] — one of this shop's orders, with allowedActions (plan steps 18 and 22) */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await requireVendor(req);
  if (session instanceof Response) return session;
  const { id } = await params;
  const bad = invalidIdError(id, "Order");
  if (bad) return bad;
  try {
    await connect();
    const order = await MaterialOrder.findOne({ _id: id, vendorId: session.vendorId, status: { $in: VENDOR_VISIBLE_STATUSES } }).lean();
    if (!order) return errorResponse("Order not found", 404);
    return successResponse(vendorOrderJson(order as never, await namesFor([order as never])), "Order");
  } catch (error) {
    logger.error("GET /api/vendor/orders/[id] error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to load the order", 500, error);
  }
}
