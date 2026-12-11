import { NextRequest } from "next/server";
import { sendLiveVendorDigest } from "@/lib/services/vendorAdmin";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

/**
 * Daily email to the super-admin (SUPER_ADMIN_EMAIL) listing the vendors that went
 * live during the previous India day (Xsite-Vendor-Plan.md step 7). Vendors go live
 * without review, so this is how new shops get a look.
 *
 * Scheduled in vercel.json for 18:35 UTC (00:05 India time). Vercel Cron sends
 * `Authorization: Bearer $CRON_SECRET`; POST works too for a manual run, and
 * `?day=YYYY-MM-DD` reports a specific India day.
 */
const authorize = (req: NextRequest): boolean => {
  const cronSecret = process.env.CRON_SECRET;
  return !!cronSecret && req.headers.get("authorization") === `Bearer ${cronSecret}`;
};

export const GET = async (req: NextRequest) => {
  if (!authorize(req)) return errorResponse("Unauthorized", 401);
  try {
    const day = new URL(req.url).searchParams.get("day");
    const summary = await sendLiveVendorDigest(new Date(), day);
    return successResponse(summary, summary.sent ? "Vendor live digest sent" : "No digest sent");
  } catch (error) {
    logger.error("vendor-live-digest cron error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to send the vendor live digest", 500, error);
  }
};

export const POST = GET;
