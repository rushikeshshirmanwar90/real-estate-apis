// GET /api/payments/[id]   one payment: amount, date, method, who paid, who recorded it, the bills it
// covered and the photo (payments plan, Step 13). A partner sees only the part on their sites.
// A payment of another company, or one the caller may not see, answers 404.
import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { PayeePayment, type IPayeePayment } from "@/lib/models/Xsite/PayeePayment";
import { paymentById } from "@/lib/services/money/queries";
import { accessForRecord, authorize, bad, failure, validId } from "@/lib/services/money/routeHelpers";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import type { Types } from "mongoose";

export const GET = async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const auth = await authorize(req);
  if (auth.denied) return auth.denied;
  try {
    const { id } = await params;
    if (!validId(id)) return bad("A valid payment id is required");
    await connect();
    const payment = (await PayeePayment.findById(id).lean()) as (IPayeePayment & { _id: Types.ObjectId }) | null;
    if (!payment) return errorResponse("Payment not found.", 404);
    const { access, denied } = await accessForRecord(auth.session, payment.clientId);
    if (denied) return denied;
    const view = await paymentById(access, payment);
    if (!view) return errorResponse("Payment not found.", 404);
    return successResponse(view, "Payment retrieved successfully");
  } catch (error) {
    return failure(error, "get the payment");
  }
};
