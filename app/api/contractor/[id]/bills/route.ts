// GET  /api/contractor/[id]/bills   the work bills of a contract (the owner, admins, partners on the site, staff allowed to
//                                   manage contractors, and the contractor himself)
// POST /api/contractor/[id]/bills   send a work bill: { items: [{workItemId, qty | amount}], billDate?, note?, billNo?, photos?,
//                                   confirmOverPlan?, overPlanReason?, requestId? }
// The server copies the rate from the contract. A bill is a due only after it is approved. (payments plan, Step 16)
import { NextRequest } from "next/server";
import { Types } from "mongoose";
import { Bill } from "@/lib/models/Xsite/Bill";
import { contractSummary, sendWorkBill, withoutMaterial } from "@/lib/services/contractWork";
import { answerFor, callerOf } from "@/lib/services/money/contractRoute";
import { withRequestId } from "@/lib/services/money/requestLog";
import { parseDate, readBody } from "@/lib/services/money/routeHelpers";
import { errorResponse, successResponse } from "@/lib/utils/api-response";

type Ctx = { params: Promise<{ id: string }> };

export const GET = async (req: NextRequest, { params }: Ctx) => {
  const { id } = await params;
  const caller = await callerOf(req, id, { allow: ["manager", "own"] });
  if (caller.denied) return caller.denied;
  if (!caller.canView) return errorResponse("You can't see this contract's bills.", 403);
  const bills = await Bill.find({ contractId: new Types.ObjectId(id), kind: "work" }).sort({ billDate: -1, _id: -1 }).lean();
  const summary = await contractSummary(id);
  return successResponse({ bills, summary: caller.mode === "own" ? withoutMaterial(summary) : summary }, "Work bills");
};

const postBill = async (req: NextRequest, { params }: Ctx) => {
  const { id } = await params;
  const caller = await callerOf(req, id, { allow: ["manager", "own"] });
  if (caller.denied) return caller.denied;
  try {
    const body = await readBody(req);
    if (!body) return errorResponse("A JSON body is required", 400);
    if (!Array.isArray(body.items)) return errorResponse("Add the work done", 400);
    const billDate = parseDate(body.billDate);
    if (billDate === null) return errorResponse("billDate must be a valid date", 400);
    const photos = Array.isArray(body.photos) ? body.photos.filter((p): p is string => typeof p === "string").slice(0, 10) : undefined;
    const { bill } = await sendWorkBill({
      contract: caller.contract,
      lines: body.items as never[],
      billDate, photos,
      note: typeof body.note === "string" ? body.note.trim().slice(0, 500) : undefined,
      billNo: typeof body.billNo === "string" ? body.billNo.trim().slice(0, 60) : undefined,
      // Only a manager may go above the plan; a contractor asking for it is refused by the service
      confirmOverPlan: body.confirmOverPlan === true,
      overPlanReason: typeof body.overPlanReason === "string" ? body.overPlanReason : undefined,
      actor: caller.actor,
    });
    return successResponse(bill, "Work bill sent", 201);
  } catch (error) {
    return answerFor(error, "send the work bill");
  }
};

export const POST = withRequestId<Ctx>("contractor-bill", postBill);
