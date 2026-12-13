import { NextRequest, NextResponse } from "next/server";
import { authErrorResponse, getSession } from "@/lib/auth/session";
import { requireBuilder } from "@/lib/auth/builderSession";
import { pageParams, readJsonObject } from "@/lib/auth/vendorSession";
import connect from "@/lib/db";
import { listReviews, submitReview } from "@/lib/services/vendorTrust";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

/**
 * POST /api/vendor/reviews  { orderId, rating 1-5, onTime, qualityOk, comment? }
 *   A builder rates the shop after receiving an order (Xsite-Vendor-Plan.md step 25).
 *   One review per order; updates the shop's average rating.
 * GET /api/vendor/reviews?vendorId=&page= — a shop's reviews (who wrote them is
 *   never shown). Builders pass vendorId; a vendor without vendorId gets their own.
 */
export async function POST(req: NextRequest) {
  const session = await requireBuilder(req);
  if (session instanceof Response) return session;
  const body = await readJsonObject(req);
  if (!body) return errorResponse("Send the review as a JSON object", 400);
  try {
    await connect();
    const result = await submitReview(session, body);
    if (!result.ok) return NextResponse.json({ success: false, message: result.message, field: result.field }, { status: result.status });
    return successResponse(result.review, "Thanks for rating the shop", 201);
  } catch (error) {
    logger.error("POST /api/vendor/reviews error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to save the review", 500, error);
  }
}

export async function GET(req: NextRequest) {
  let session;
  try {
    session = await getSession(req, ["user", "superadmin"]);
  } catch (error) {
    return authErrorResponse(error);
  }
  const params = req.nextUrl.searchParams;
  const vendorId = params.get("vendorId") ?? (session.kind === "user" ? session.vendorId : null);
  if (!vendorId || !/^[a-f0-9]{24}$/i.test(vendorId)) return errorResponse("vendorId is required", 400);
  // Customers have no business reading shop reviews
  if (session.kind === "user" && !session.vendorId && session.clientIds.length === 0) return errorResponse("Not allowed", 403);
  const { page, limit } = pageParams(params, 20, 50);
  try {
    await connect();
    return successResponse(await listReviews(vendorId, page, limit), "Reviews");
  } catch (error) {
    logger.error("GET /api/vendor/reviews error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to load reviews", 500, error);
  }
}
