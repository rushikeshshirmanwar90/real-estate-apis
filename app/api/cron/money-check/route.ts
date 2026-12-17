import { NextRequest } from "next/server";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";
import { transporter } from "@/lib/transporter";
import { runMoneyCheck } from "@/lib/services/money/check";

// Nightly (plan step 9): compares every bill's `paid` with its payments and
// emails the owner if any differ. Vercel Cron sends `Authorization: Bearer $CRON_SECRET`.
const authorize = (req: NextRequest): boolean => {
  const cronSecret = process.env.CRON_SECRET;
  return !!cronSecret && req.headers.get("authorization") === `Bearer ${cronSecret}`;
};

export const GET = async (req: NextRequest) => {
  if (!authorize(req)) return errorResponse("Unauthorized", 401);
  try {
    const summary = await runMoneyCheck(async (subject, text) => {
      const to = process.env.SUPER_ADMIN_EMAIL?.trim();
      if (!to) {
        logger.error("money-check: SUPER_ADMIN_EMAIL is not set, so the mismatch email was not sent", { subject });
        throw new Error("SUPER_ADMIN_EMAIL is not set");
      }
      await transporter.sendMail({ from: `"Xsite" <${process.env.SMTP_USER}>`, to, subject, text });
    });
    return successResponse(summary, "Money check completed");
  } catch (error) {
    logger.error("money-check cron error:", error);
    return errorResponse("Money check failed", 500, error);
  }
};

export const POST = GET;
