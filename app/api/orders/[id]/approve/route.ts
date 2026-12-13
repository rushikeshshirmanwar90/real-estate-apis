import { NextRequest } from "next/server";
import { requireBuilder, serviceErrorResponse } from "@/lib/auth/builderSession";
import { readJsonObject } from "@/lib/auth/vendorSession";
import connect from "@/lib/db";
import { builderOrderJson, decideRequest, loadBuilderOrder, namesFor } from "@/lib/services/orderService";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

/**
 * POST /api/orders/[id]/approve  { approve: true } or { approve: false, reason? }
 * The company owner or an admin turns a staff member's order request into a real
 * order (stock reserved, shop told), or declines it (Xsite-Vendor-Plan.md step 24).
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await requireBuilder(req);
  if (session instanceof Response) return session;
  const { id } = await params;
  const body = await readJsonObject(req);
  if (!body || typeof body.approve !== "boolean") return errorResponse("Send { approve: true } or { approve: false, reason }", 400);
  try {
    await connect();
    const order = await loadBuilderOrder(session, id);
    if ("ok" in order) return serviceErrorResponse(order);
    const result = await decideRequest(session, order, body.approve, body.reason);
    if (!result.ok) return serviceErrorResponse(result);
    return successResponse(builderOrderJson(result.order, await namesFor([result.order])), result.message);
  } catch (error) {
    logger.error("POST /api/orders/[id]/approve error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to save", 500, error);
  }
}
