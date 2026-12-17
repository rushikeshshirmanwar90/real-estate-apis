// POST /api/bills/[id]/discount   { amount (paise), reason }
// Owner or admin only. Rounds off or discounts a bill: lowers what is due, never above the due
// (payments plan, Step 12).
import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { Bill } from "@/lib/models/Xsite/Bill";
import { addDiscount } from "@/lib/services/money";
import { accessForRecord, authorize, bad, failure, readBody, validId } from "@/lib/services/money/routeHelpers";
import { errorResponse, successResponse } from "@/lib/utils/api-response";

export const POST = async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const auth = await authorize(req);
  if (auth.denied) return auth.denied;
  try {
    const { id } = await params;
    if (!validId(id)) return bad("A valid bill id is required");
    const body = (await readBody(req)) ?? {};
    await connect();
    const found = (await Bill.findById(id).select("clientId").lean()) as { clientId: unknown } | null;
    if (!found) return errorResponse("Bill not found.", 404);
    const { access, denied } = await accessForRecord(auth.session, found.clientId);
    if (denied) return denied;
    if (!access.admin) return errorResponse("Only the owner or an admin can give a discount.", 403);

    const { bill } = await addDiscount({
      clientId: String(found.clientId), billId: id, amount: body.amount as number, reason: body.reason as string, actor: access.actor,
    });
    return successResponse(
      {
        id: String(bill._id), total: bill.total, discount: bill.discount, held: bill.held, paid: bill.paid,
        due: bill.total - bill.discount - bill.held - bill.paid, status: bill.status, discountReason: bill.discountReason,
      },
      "Discount given"
    );
  } catch (error) {
    return failure(error, "give the discount");
  }
};
