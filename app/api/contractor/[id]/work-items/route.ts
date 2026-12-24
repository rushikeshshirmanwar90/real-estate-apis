// PATCH /api/contractor/[id]/work-items   add works, or change a rate, a planned quantity or a fixed amount
//   body: { add?: [{name, unit, rate, qty | amount}], change?: [{workItemId, rate?, qty?, amount?}], drop?: [workItemId], reason? }
// After the first bill a change needs a reason. A bill already sent keeps its rate. (payments plan, Step 16)
import { NextRequest } from "next/server";
import { changeWorkItems, hasRates, settleAdvance } from "@/lib/services/contractWork";
import { answerFor, callerOf } from "@/lib/services/money/contractRoute";
import { readBody } from "@/lib/services/money/routeHelpers";
import { errorResponse, successResponse } from "@/lib/utils/api-response";

type Ctx = { params: Promise<{ id: string }> };

export const PATCH = async (req: NextRequest, { params }: Ctx) => {
  const { id } = await params;
  const caller = await callerOf(req, id, { allow: ["manager"] });
  if (caller.denied) return caller.denied;
  try {
    const body = await readBody(req);
    if (!body) return errorResponse("A JSON body is required", 400);
    const add = Array.isArray(body.add) ? (body.add as never[]) : undefined;
    const change = Array.isArray(body.change) ? (body.change as never[]) : undefined;
    const drop = Array.isArray(body.drop) ? (body.drop as unknown[]) : undefined;
    if (!add?.length && !change?.length && !drop?.length) return errorResponse("Nothing to change", 400);
    const contract = await changeWorkItems({
      contractId: id, add, change, drop,
      reason: typeof body.reason === "string" ? body.reason : undefined,
      by: caller.actor.id,
    });
    // A smaller contract can leave less to give than the bills due
    await settleAdvance({ contractId: id, by: caller.actor.id });
    return successResponse({ ...contract, hasRates: hasRates(contract) }, "Works updated");
  } catch (error) {
    return answerFor(error, "update the works");
  }
};
