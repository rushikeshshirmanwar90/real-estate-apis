// POST /api/payments/[id]/reverse   { reason, requestId? }
// Owner or admin only. Undoes a payment with a reversal entry: both stay in the list, the bills it
// paid are due again, and its partner account line is voided (payments plan, Step 12).
import { NextRequest } from "next/server";
import { PayeePayment } from "@/lib/models/Xsite/PayeePayment";
import connect from "@/lib/db";
import { reversePayment } from "@/lib/services/money";
import { accessForRecord, authorize, bad, failure, readBody, validId } from "@/lib/services/money/routeHelpers";
import { withRequestId } from "@/lib/services/money/requestLog";
import { errorResponse, successResponse } from "@/lib/utils/api-response";

const post = async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const auth = await authorize(req);
  if (auth.denied) return auth.denied;
  try {
    const { id } = await params;
    if (!validId(id)) return bad("A valid payment id is required");
    const body = (await readBody(req)) ?? {};
    await connect();
    const payment = (await PayeePayment.findById(id).select("clientId").lean()) as { clientId: unknown } | null;
    if (!payment) return errorResponse("Payment not found.", 404);
    const { access, denied } = await accessForRecord(auth.session, payment.clientId);
    if (denied) return denied;
    if (!access.admin) return errorResponse("Only the owner or an admin can reverse a payment.", 403);

    const { reversal, replayed } = await reversePayment({
      clientId: String(payment.clientId),
      paymentId: id,
      reason: body.reason as string,
      requestId: typeof body.requestId === "string" ? body.requestId : undefined,
      actor: access.actor,
    });
    return successResponse(
      {
        id: String(reversal._id), amount: reversal.amount, date: reversal.date, isReversal: true,
        reversesId: String(reversal.reversesId), reason: reversal.reason, replayed,
      },
      "Payment reversed"
    );
  } catch (error) {
    return failure(error, "reverse the payment");
  }
};

export const POST = withRequestId("POST /api/payments/[id]/reverse", post);
