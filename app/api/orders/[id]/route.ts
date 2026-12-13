import { NextRequest } from "next/server";
import { requireBuilder, serviceErrorResponse } from "@/lib/auth/builderSession";
import connect from "@/lib/db";
import { builderOrderJson, loadBuilderOrder, namesFor } from "@/lib/services/orderService";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

/** GET /api/orders/[id] — one order, for any account of the builder company (plan step 21) */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await requireBuilder(req);
  if (session instanceof Response) return session;
  const { id } = await params;
  try {
    await connect();
    const order = await loadBuilderOrder(session, id);
    if ("ok" in order) return serviceErrorResponse(order);
    return successResponse(builderOrderJson(order, await namesFor([order])), "Order");
  } catch (error) {
    logger.error("GET /api/orders/[id] error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to load the order", 500, error);
  }
}
