// POST /api/contractor/[id]/settle   final settlement, in two steps (payments plan, Step 16)
//   { action: "release" }                       give back the security money; the balance is then paid in the usual way
//   { action: "complete", closeReason? }        close the contract: nothing waiting, no security money held, nothing due
//                                               (or the owner closes the rest with a reason); sqft never billed is closed
import { NextRequest } from "next/server";
import { completeContract, releaseSecurity } from "@/lib/services/contractWork";
import { answerFor, callerOf } from "@/lib/services/money/contractRoute";
import { readBody } from "@/lib/services/money/routeHelpers";
import { errorResponse, successResponse } from "@/lib/utils/api-response";

type Ctx = { params: Promise<{ id: string }> };

export const POST = async (req: NextRequest, { params }: Ctx) => {
  const { id } = await params;
  const caller = await callerOf(req, id, { allow: ["manager"] });
  if (caller.denied) return caller.denied;
  try {
    const body = await readBody(req);
    if (!body) return errorResponse("A JSON body is required", 400);
    if (body.action === "release") {
      return successResponse(await releaseSecurity({ contract: caller.contract, actor: caller.actor }), "Security money given back");
    }
    if (body.action === "complete") {
      const done = await completeContract({
        contract: caller.contract,
        closeReason: typeof body.closeReason === "string" ? body.closeReason : undefined,
        actor: caller.actor,
      });
      return successResponse(done, "Contract completed");
    }
    return errorResponse("action must be 'release' or 'complete'", 400);
  } catch (error) {
    return answerFor(error, "settle the contract");
  }
};
