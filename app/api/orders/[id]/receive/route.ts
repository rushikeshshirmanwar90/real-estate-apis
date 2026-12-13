import { NextRequest } from "next/server";
import { requireBuilder, serviceErrorResponse } from "@/lib/auth/builderSession";
import { readJsonObject } from "@/lib/auth/vendorSession";
import connect from "@/lib/db";
import { receiveOrder } from "@/lib/services/orderReceive";
import { builderOrderJson, loadBuilderOrder, namesFor } from "@/lib/services/orderService";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

/**
 * POST /api/orders/[id]/receive (Xsite-Vendor-Plan.md step 19)
 *   { items: [{ productId, qtyReceived }], materialImages?, billImages?,
 *     paymentStatus?: "full" | "partial" | "unpaid", amountPaid? (rupees, partial only),
 *     commitmentDate? (required unless paid in full), paidBy?, receivedBy? }
 * Adds what arrived to the project's stock through Add Stock (same costs, payment
 * reminders and activity feed). Status becomes received, or partially_received when
 * something is short (the shop then sends the rest or closes the order).
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await requireBuilder(req);
  if (session instanceof Response) return session;
  const { id } = await params;
  const body = await readJsonObject(req);
  if (!body) return errorResponse("Send what arrived as a JSON object", 400);
  try {
    await connect();
    const order = await loadBuilderOrder(session, id);
    if ("ok" in order) return serviceErrorResponse(order);
    const result = await receiveOrder({ session, order, body, req });
    if (!result.ok) return serviceErrorResponse(result);
    return successResponse(
      { order: builderOrderJson(result.order, await namesFor([result.order])), failed: result.failed ?? [] },
      result.message
    );
  } catch (error) {
    logger.error("POST /api/orders/[id]/receive error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to save the receipt", 500, error);
  }
}
