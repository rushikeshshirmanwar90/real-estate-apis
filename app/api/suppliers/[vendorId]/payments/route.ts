import { withRequestId } from "@/lib/services/money/requestLog";
import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { requireCompany, serviceErrorResponse } from "@/lib/auth/builderSession";
import { invalidIdError, readJsonObject } from "@/lib/auth/vendorSession";
import { accountName } from "@/lib/services/orderService";
import { recordSupplierPayment, rupees } from "@/lib/services/vendorPayments";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

/**
 * POST /api/suppliers/[vendorId]/payments
 *   { clientId, amount (rupees), method: cash|upi|bank|cheque|other, note?, orderId? }
 * Records money the company paid a shop. Without orderId it settles the oldest
 * unpaid orders first. Also updates the project's material batches (cost reports,
 * payment reminders) and tells the shop. Owner and admins only.
 */
async function postSupplierPayment(req: NextRequest, { params }: { params: Promise<{ vendorId: string }> }) {
  const { vendorId } = await params;
  const body = await readJsonObject(req);
  if (!body) return errorResponse("Send the payment as a JSON object", 400);

  const session = await requireCompany(req, body.clientId, { manage: true });
  if (session instanceof Response) return session;
  const bad = invalidIdError(vendorId, "Shop");
  if (bad) return bad;

  try {
    await connect();
    const result = await recordSupplierPayment({
      clientId: session.clientId,
      vendorId,
      amount: body.amount,
      method: body.method,
      note: body.note,
      orderId: body.orderId,
      requestId: typeof body.requestId === "string" ? body.requestId : undefined,
      byUserId: session.loginUserId,
      byName: await accountName(session),
      req,
    });
    if (!result.ok) return serviceErrorResponse(result);
    return successResponse(
      { total: result.total, applied: result.applied, warnings: result.warnings },
      `Recorded ${rupees(result.total)} paid`
    );
  } catch (error) {
    logger.error("POST /api/suppliers/[vendorId]/payments error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to record the payment", 500, error);
  }
}

// A request sent twice (same requestId) is done once; the second answer repeats the first (plan step 9)
export const POST = withRequestId("suppliers/payments", postSupplierPayment);
