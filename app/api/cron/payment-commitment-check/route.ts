import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";
import { PaymentCommitment } from "@/lib/models/Xsite/PaymentCommitment";
import {
  sendCommitmentReminder,
  sendCommitmentDueToday,
  sendCommitmentOverdue,
} from "@/lib/services/paymentCommitmentNotifier";
import { commitmentStep } from "@/lib/services/paymentCommitmentService";
import { syncAllOrdersWithSite } from "@/lib/services/orderSiteSync";

const runCheck = async () => {
  await connect();

  // First, shop orders and their site batches are brought in line (payments-plane.md,
  // Step 3A R3), so the reminders below go out with the right amounts
  let orderSync: Awaited<ReturnType<typeof syncAllOrdersWithSite>> | { error: string };
  try {
    orderSync = await syncAllOrdersWithSite();
  } catch (error) {
    logger.error("payment-commitment-check: shop order sync failed:", error);
    orderSync = { error: error instanceof Error ? error.message : "Unknown error" };
  }

  const now = new Date();
  const commitments = await PaymentCommitment.find({
    status: { $in: ["pending", "reminded"] },
  });

  let remindersSent = 0;
  let overdueSent = 0;
  let dueTodaySent = 0;
  const errors: { commitmentId: string; error: string }[] = [];

  for (const commitment of commitments) {
    try {
      // Step 5: a reminder when 2 days or less are left, "due today" on the
      // day, overdue only from the next day; each once per promised date.
      // The marker is saved only if nobody sent it at the same moment.
      const step = commitmentStep(commitment, now);
      if (!step) continue;
      const marker = step === "overdue" ? "overdueNotifiedAt" : step === "due_today" ? "dueTodaySentAt" : "reminderSentAt";
      const claimed = await PaymentCommitment.findOneAndUpdate(
        {
          _id: commitment._id,
          status: { $in: ["pending", "reminded"] },
          commitmentDate: commitment.commitmentDate,
          [marker]: null,
        },
        { $set: { [marker]: now, status: step === "overdue" ? "overdue" : "reminded" } },
        { new: true }
      ).lean();
      if (!claimed) continue;

      if (step === "overdue") {
        await sendCommitmentOverdue(claimed as never);
        overdueSent++;
      } else if (step === "due_today") {
        await sendCommitmentDueToday(claimed as never);
        dueTodaySent++;
      } else {
        await sendCommitmentReminder(claimed as never);
        remindersSent++;
      }
    } catch (error) {
      logger.error(`payment-commitment-check: failed for ${commitment._id}:`, error);
      errors.push({
        commitmentId: String(commitment._id),
        error: error instanceof Error ? error.message : "Unknown error",
      });
    }
  }

  const summary = {
    orderSync,
    scanned: commitments.length,
    remindersSent,
    dueTodaySent,
    overdueSent,
    errors,
    timestamp: now.toISOString(),
  };
  logger.info(
    `payment-commitment-check completed: scanned ${commitments.length}, ${remindersSent} reminders, ${dueTodaySent} due today, ${overdueSent} overdue, ${errors.length} errors`
  );
  return summary;
};

// Vercel Cron triggers scheduled routes with a GET request, sending
// `Authorization: Bearer $CRON_SECRET` automatically when CRON_SECRET is set.
// POST is also exposed (same auth) for manual/external triggering — the
// existing push-token/maintenance/schedule route is POST-only and gated by
// checkValidClient's bearer token, which Vercel's scheduler never sends, so
// it can never actually fire from vercel.json; this route avoids that bug.
const authorize = (req: NextRequest): boolean => {
  const authHeader = req.headers.get("authorization");
  const cronSecret = process.env.CRON_SECRET;
  return !!cronSecret && authHeader === `Bearer ${cronSecret}`;
};

export const GET = async (req: NextRequest) => {
  if (!authorize(req)) return errorResponse("Unauthorized", 401);
  try {
    const summary = await runCheck();
    return successResponse(summary, "Payment commitment check completed");
  } catch (error) {
    logger.error("payment-commitment-check cron error:", error);
    return errorResponse("Internal server error during commitment check", 500, error);
  }
};

export const POST = GET;
