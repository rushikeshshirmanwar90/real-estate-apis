import { NextRequest } from "next/server";
import { serviceErrorResponse } from "@/lib/auth/builderSession";
import { invalidIdError, readJsonObject, requireVendor } from "@/lib/auth/vendorSession";
import connect from "@/lib/db";
import { namesFor, vendorOrderAction, vendorOrderJson } from "@/lib/services/orderService";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

/**
 * POST /api/vendor/orders/[id]/action (Xsite-Vendor-Plan.md steps 18 and 20)
 *   { action: "accept" }                                   placed → accepted
 *   { action: "reject", reason }                           placed → rejected, stock released
 *   { action: "pack" }                                     accepted → packed
 *   { action: "dispatch", driverPhone, driverName?, vehicleNo? }
 *                                                          accepted/packed → dispatched, stock leaves the shop
 *   { action: "deliver", images?: [{url, publicId}], receivedBy? }
 *                                                          dispatched → delivered (photo from …/photo)
 *   { action: "cancel", reason }                           accepted/packed → cancelled, stock released
 *   { action: "dispatch_rest" }                            partially_received → dispatched
 *   { action: "close_shortfall", reason, restock? }        partially_received → received
 * A move that doesn't fit the order's status returns 409 (code "wrong_status").
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await requireVendor(req);
  if (session instanceof Response) return session;
  const { id } = await params;
  const bad = invalidIdError(id, "Order");
  if (bad) return bad;
  const body = await readJsonObject(req);
  if (!body) return errorResponse("Send the action as a JSON object", 400);

  try {
    await connect();
    const result = await vendorOrderAction({ vendorId: session.vendorId, orderId: id, loginUserId: session.loginUserId, action: body.action, body });
    if (!result.ok) return serviceErrorResponse(result);
    logger.info("Vendor order action", { orderId: id, action: body.action, status: result.order.status });
    return successResponse(vendorOrderJson(result.order, await namesFor([result.order])), result.message);
  } catch (error) {
    logger.error("POST /api/vendor/orders/[id]/action error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to update the order", 500, error);
  }
}
