import { NextRequest } from "next/server";
import { requireBuilder, serviceErrorResponse } from "@/lib/auth/builderSession";
import { readJsonObject } from "@/lib/auth/vendorSession";
import connect from "@/lib/db";
import { builderOrderJson, cancelByBuilder, loadBuilderOrder, namesFor } from "@/lib/services/orderService";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

/**
 * POST /api/orders/[id]/cancel  { reason } — the builder cancels (Xsite-Vendor-Plan.md
 * step 20) while the order is requested, placed, accepted or packed; never after
 * dispatch. Reserved stock is released and the shop is told. Staff may cancel only
 * orders they placed. (The shop rejects or cancels through /api/vendor/orders/[id]/action.)
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await requireBuilder(req);
  if (session instanceof Response) return session;
  const { id } = await params;
  const body = (await readJsonObject(req)) ?? {};
  try {
    await connect();
    const order = await loadBuilderOrder(session, id);
    if ("ok" in order) return serviceErrorResponse(order);
    const result = await cancelByBuilder(session, order, body.reason);
    if (!result.ok) return serviceErrorResponse(result);
    return successResponse(builderOrderJson(result.order, await namesFor([result.order])), result.message);
  } catch (error) {
    logger.error("POST /api/orders/[id]/cancel error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to cancel the order", 500, error);
  }
}
