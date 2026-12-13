import { NextRequest } from "next/server";
import { Types } from "mongoose";
import { requireBuilder, serviceErrorResponse } from "@/lib/auth/builderSession";
import { projectAccessError } from "@/lib/auth/session";
import { readJsonObject, pageParams } from "@/lib/auth/vendorSession";
import connect from "@/lib/db";
import { ORDER_STATUSES } from "@/lib/models/Xsite/MaterialOrder";
import {
  BUILDER_STATUS_GROUPS,
  builderOrderJson,
  listOrders,
  namesFor,
  placeOrder,
  statusFilter,
} from "@/lib/services/orderService";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";
import { hitRateLimit } from "@/lib/utils/rateLimit";

/**
 * POST /api/orders — place an order (Xsite-Vendor-Plan.md step 17)
 *   { projectId, vendorId, items: [{ productId, qty }], sectionId?, miniSectionId?,
 *     requiredBy?, note?, deliveryAddress?: { line?, contactName?, contactPhone? } }
 *   Prices come from the shop's products. Stock is reserved at once; if any item is
 *   short the whole order fails ("Only N left of X", code "short"). Staff without the
 *   "placeOrders" permission get a request (status "requested") for an admin (step 24).
 *   Other codes: needs_location, blocked, vendor_unavailable, out_of_range,
 *   below_minimum, unpriced, product_gone.
 *
 * GET /api/orders?clientId=&projectId=&status=&page=&limit= — the company's orders.
 *   status: a status, or approval | open | on_the_way | done
 */
export async function POST(req: NextRequest) {
  const session = await requireBuilder(req);
  if (session instanceof Response) return session;
  const body = await readJsonObject(req);
  if (!body) return errorResponse("Send the order as a JSON object", 400);

  try {
    const limit = await hitRateLimit(`order-place:${session.loginUserId}`, 60, 60 * 60);
    if (!limit.allowed) return errorResponse("Too many orders in an hour. Please wait a little.", 429);

    await connect();
    // The project must belong to one of this account's companies
    const denied = await projectAccessError(session, body.projectId);
    if (denied) return denied;

    const result = await placeOrder(session, body);
    if (!result.ok) return serviceErrorResponse(result);
    const names = await namesFor([result.order]);
    return successResponse(
      { order: builderOrderJson(result.order, names), requested: result.requested },
      result.requested ? "Sent to your admin for approval" : `Order ${result.order.orderNo} sent to the shop`,
      201
    );
  } catch (error) {
    logger.error("POST /api/orders error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to place the order", 500, error);
  }
}

export async function GET(req: NextRequest) {
  const session = await requireBuilder(req);
  if (session instanceof Response) return session;
  const params = req.nextUrl.searchParams;
  const clientId = params.get("clientId") ?? session.clientIds[0];
  if (!session.clientIds.includes(clientId)) return errorResponse("You don't have access to this company's data", 403);

  const filter: Record<string, unknown> = { clientId: new Types.ObjectId(clientId) };
  const projectId = params.get("projectId");
  if (projectId) {
    if (!/^[a-f0-9]{24}$/i.test(projectId)) return errorResponse("A valid projectId is required", 400);
    filter.projectId = new Types.ObjectId(projectId);
  }
  const vendorId = params.get("vendorId");
  if (vendorId && /^[a-f0-9]{24}$/i.test(vendorId)) filter.vendorId = new Types.ObjectId(vendorId);
  const statuses = statusFilter(params.get("status"), BUILDER_STATUS_GROUPS, ORDER_STATUSES);
  if (statuses && "ok" in statuses) return serviceErrorResponse(statuses);
  if (statuses) filter.status = { $in: statuses };
  const { page, limit } = pageParams(params, 20, 50);

  try {
    await connect();
    const result = await listOrders(filter, page, limit);
    const names = await namesFor(result.orders);
    return successResponse({ ...result, orders: result.orders.map((o) => builderOrderJson(o, names)) }, "Orders");
  } catch (error) {
    logger.error("GET /api/orders error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to load orders", 500, error);
  }
}
