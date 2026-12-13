import { NextRequest, NextResponse } from "next/server";
import { requireBuilder } from "@/lib/auth/builderSession";
import { readJsonObject } from "@/lib/auth/vendorSession";
import connect from "@/lib/db";
import { reportVendor } from "@/lib/services/vendorTrust";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";
import { hitRateLimit } from "@/lib/utils/rateLimit";

/**
 * POST /api/vendor/report  { vendorId, reason, orderId?, clientId? }
 * A builder flags a shop (Xsite-Vendor-Plan.md step 25). One report per company and
 * shop (reporting again updates the reason). When 3 different builders have
 * reported it, the shop is hidden from builders until the super-admin reviews it.
 */
export async function POST(req: NextRequest) {
  const session = await requireBuilder(req);
  if (session instanceof Response) return session;
  const body = await readJsonObject(req);
  if (!body) return errorResponse("Send the report as a JSON object", 400);
  try {
    const limit = await hitRateLimit(`vendor-report:${session.loginUserId}`, 10, 24 * 60 * 60);
    if (!limit.allowed) return errorResponse("Too many reports today", 429);
    await connect();
    const result = await reportVendor(session, body);
    if (!result.ok) return NextResponse.json({ success: false, message: result.message, field: result.field }, { status: result.status });
    return successResponse({ held: result.held }, "Thanks. Our team will look into it.");
  } catch (error) {
    logger.error("POST /api/vendor/report error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to send the report", 500, error);
  }
}
