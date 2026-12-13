import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { sendLowStockDigests } from "@/lib/services/vendorLowStock";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

/**
 * Daily push to each live shop listing what is out of stock or running low
 * (Xsite-Vendor-Plan.md step 23). Scheduled in vercel.json for 03:30 UTC (09:00
 * India time). Vercel Cron sends `Authorization: Bearer $CRON_SECRET`; POST works
 * too for a manual run.
 */
const authorize = (req: NextRequest): boolean => {
  const cronSecret = process.env.CRON_SECRET;
  return !!cronSecret && req.headers.get("authorization") === `Bearer ${cronSecret}`;
};

export const GET = async (req: NextRequest) => {
  if (!authorize(req)) return errorResponse("Unauthorized", 401);
  try {
    await connect();
    const summary = await sendLowStockDigests();
    return successResponse(summary, `Low-stock reminders sent to ${summary.sent} shop(s)`);
  } catch (error) {
    logger.error("vendor-low-stock cron error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to send low-stock reminders", 500, error);
  }
};

export const POST = GET;
