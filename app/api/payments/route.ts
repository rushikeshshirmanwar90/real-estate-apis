// GET  /api/payments?clientId=&projectId=&payeeId=&from=&to=&method=&page=&limit=   the list of payments
// POST /api/payments                                                               record a payment or an advance
// (payments plan, Step 12). Amounts are whole paise.
//
// Who: the owner and admins (every site); an active partner (their own sites); staff with
// manageContractors (contractors only, never their own contract). Everyone else is refused.
// Money is written only by the money service. The POST takes a `requestId`: the same one
// again saves once and gives the first answer.
import { NextRequest } from "next/server";
import { PAYMENT_METHODS, type PaymentMethod } from "@/lib/models/Xsite/PayeePayment";
import { moneyAccess } from "@/lib/services/money/access";
import { recordPayment } from "@/lib/services/money";
import { listPayments } from "@/lib/services/money/queries";
import { withRequestId } from "@/lib/services/money/requestLog";
import { authorize, bad, failure, parseDate, readBody, validId } from "@/lib/services/money/routeHelpers";
import { errorResponse, successResponse } from "@/lib/utils/api-response";

export const GET = async (req: NextRequest) => {
  const auth = await authorize(req);
  if (auth.denied) return auth.denied;
  try {
    const { searchParams } = new URL(req.url);
    const clientId = searchParams.get("clientId");
    if (!validId(clientId)) return bad("A valid clientId is required");
    const projectId = searchParams.get("projectId") || undefined;
    const payeeId = searchParams.get("payeeId") || undefined;
    if (projectId && !validId(projectId)) return bad("projectId is not valid");
    if (payeeId && !validId(payeeId)) return bad("payeeId is not valid");
    const method = searchParams.get("method") || undefined;
    if (method && !PAYMENT_METHODS.includes(method as PaymentMethod)) return bad("Unknown payment method");
    const from = parseDate(searchParams.get("from"));
    const to = parseDate(searchParams.get("to"), true);
    if (from === null || to === null) return bad("from and to must be dates");

    const { access, denied } = await moneyAccess(auth.session, clientId);
    if (denied) return denied;
    if (projectId && !access.admin && !access.parts.some((p) => p.sites === "all" || p.sites.includes(projectId))) {
      return errorResponse("You are not allowed to see this site's payments.", 403);
    }
    const data = await listPayments(access, clientId, {
      projectId, payeeId, method: method as PaymentMethod | undefined, from, to,
      page: searchParams.get("page"), limit: searchParams.get("limit"),
    });
    return successResponse(data, "Payments retrieved successfully");
  } catch (error) {
    return failure(error, "get payments");
  }
};

const post = async (req: NextRequest) => {
  const auth = await authorize(req);
  if (auth.denied) return auth.denied;
  try {
    const body = await readBody(req);
    if (!body) return bad("A JSON body is required");
    const { clientId, payeeId } = body;
    if (!validId(clientId)) return bad("A valid clientId is required");
    if (!validId(payeeId)) return bad("A valid payeeId is required");
    const date = parseDate(body.date);
    if (date === null) return bad("date is not a date");
    if (body.allocations !== undefined && !Array.isArray(body.allocations)) return bad("allocations must be a list");
    if (body.projectIds !== undefined && !Array.isArray(body.projectIds)) return bad("projectIds must be a list");

    const { access, denied } = await moneyAccess(auth.session, clientId);
    if (denied) return denied;
    if (access.ownOnly) return errorResponse("You are not allowed to record payments.", 403);

    const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 500) : undefined);
    const { payment, advance, replayed } = await recordPayment({
      clientId,
      payeeId,
      amount: body.amount as number,
      method: body.method as PaymentMethod,
      date,
      reference: text(body.reference),
      note: text(body.note),
      proof: text(body.proof),
      allocations: body.allocations as Array<{ billId: string; amount?: number }> | undefined,
      projectIds: body.projectIds as string[] | undefined,
      asAdvance: body.asAdvance === true,
      advanceProjectId: validId(body.advanceProjectId) ? body.advanceProjectId : undefined,
      paidBy: body.paidBy,
      requestId: text(body.requestId),
      actor: access.actor,
    });
    return successResponse(
      {
        id: String(payment._id), payeeId: String(payment.payeeId), amount: payment.amount, method: payment.method, date: payment.date,
        allocations: payment.allocations.map((a) => ({ billId: String(a.billId), projectId: String(a.projectId), amount: a.amount })),
        advance, replayed,
      },
      replayed ? "This payment was already recorded" : "Payment recorded successfully"
    );
  } catch (error) {
    return failure(error, "record the payment");
  }
};

export const POST = withRequestId("POST /api/payments", post);
