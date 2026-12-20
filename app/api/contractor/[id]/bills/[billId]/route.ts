// PATCH /api/contractor/[id]/bills/[billId]
//   { action: "approve", corrections?: [{workItemId, qty | amount}], confirmOverPlan?, overPlanReason? }
//   { action: "reject", reason }
// The owner, an admin or a partner on the site, never on their own contract. The approver may correct the
// quantities: both numbers are kept (sent 1,600, approved 1,500). Only an approved bill becomes a due.
import { NextRequest } from "next/server";
import { approveBill, rejectBill } from "@/lib/services/contractWork";
import { answerFor, callerOf } from "@/lib/services/money/contractRoute";
import { withRequestId } from "@/lib/services/money/requestLog";
import { readBody } from "@/lib/services/money/routeHelpers";
import { invalidateCachePattern, safeRedisDelCache } from "@/lib/utils/redis-helpers";
import { errorResponse, successResponse } from "@/lib/utils/api-response";

type Ctx = { params: Promise<{ id: string; billId: string }> };

const answerBill = async (req: NextRequest, { params }: Ctx) => {
  const { id, billId } = await params;
  const caller = await callerOf(req, id, { allow: ["manager"] });
  if (caller.denied) return caller.denied;
  try {
    const body = await readBody(req);
    if (!body) return errorResponse("A JSON body is required", 400);
    if (body.action === "approve") {
      const { bill, advanceUsed } = await approveBill({
        contract: caller.contract, billId,
        corrections: Array.isArray(body.corrections) ? (body.corrections as never[]) : undefined,
        confirmOverPlan: body.confirmOverPlan === true,
        overPlanReason: typeof body.overPlanReason === "string" ? body.overPlanReason : undefined,
        actor: caller.actor,
      });
      await safeRedisDelCache(`project:${bill.projectId}`);
      await invalidateCachePattern("projects:*");
      return successResponse({ bill, advanceUsed }, "Work bill approved");
    }
    if (body.action === "reject") {
      const { bill } = await rejectBill({ contract: caller.contract, billId, reason: String(body.reason ?? ""), actor: caller.actor });
      return successResponse({ bill }, "Work bill rejected");
    }
    return errorResponse("action must be 'approve' or 'reject'", 400);
  } catch (error) {
    return answerFor(error, "answer the work bill");
  }
};

export const PATCH = withRequestId<Ctx>("contractor-bill-answer", answerBill);
