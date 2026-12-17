// GET   /api/payees/[id]    one account: bills, payments and balance (pages: billPage, paymentPage, limit)
// PATCH /api/payees/[id]    { name?, phone?, upiId?, mergeInto? }   owner or admin only
// (payments plan, Step 12.) Amounts are whole paise.
// A payee of another company answers 404, so ids of others can't be found out.
import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { Payee, type IPayee } from "@/lib/models/Xsite/Payee";
import { partFor } from "@/lib/services/money/access";
import { mergePayees, payeeAccount, payeeView, updatePayee } from "@/lib/services/money/queries";
import { accessForRecord, authorize, bad, failure, readBody, validId } from "@/lib/services/money/routeHelpers";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import type { Types } from "mongoose";

type Doc = IPayee & { _id: Types.ObjectId };
type Ctx = { params: Promise<{ id: string }> };

export const GET = async (req: NextRequest, { params }: Ctx) => {
  const auth = await authorize(req);
  if (auth.denied) return auth.denied;
  try {
    const { id } = await params;
    if (!validId(id)) return bad("A valid payee id is required");
    await connect();
    const payee = (await Payee.findById(id).lean()) as Doc | null;
    if (!payee) return errorResponse("Payee not found.", 404);
    const { access, denied } = await accessForRecord(auth.session, payee.clientId);
    if (denied) return denied;
    if (!partFor(access, payee)) return errorResponse("Payee not found.", 404);

    const { searchParams } = new URL(req.url);
    const data = await payeeAccount(access, payee.clientId, payee, {
      billPage: searchParams.get("billPage"), paymentPage: searchParams.get("paymentPage"), limit: searchParams.get("limit"),
    });
    return successResponse(data, "Payee account retrieved successfully");
  } catch (error) {
    return failure(error, "get the payee account");
  }
};

export const PATCH = async (req: NextRequest, { params }: Ctx) => {
  const auth = await authorize(req);
  if (auth.denied) return auth.denied;
  try {
    const { id } = await params;
    if (!validId(id)) return bad("A valid payee id is required");
    const body = await readBody(req);
    if (!body) return bad("A JSON body is required");
    await connect();
    const payee = (await Payee.findById(id).lean()) as Doc | null;
    if (!payee) return errorResponse("Payee not found.", 404);
    const { access, denied } = await accessForRecord(auth.session, payee.clientId);
    if (denied) return denied;
    if (!access.admin) return errorResponse("Only the owner or an admin can edit or join vendors.", 403);

    let current = payee;
    if (body.mergeInto !== undefined) {
      if (["name", "phone", "upiId"].some((k) => body[k] !== undefined)) return bad("Join vendors in a separate request from editing one.");
      current = await mergePayees(payee, body.mergeInto);
    } else {
      current = await updatePayee(payee, { name: body.name, phone: body.phone, upiId: body.upiId });
    }
    return successResponse(payeeView(current), body.mergeInto !== undefined ? "Vendors joined" : "Payee updated");
  } catch (error) {
    if ((error as { code?: number } | null)?.code === 11000) return errorResponse("Another one has this name. Merge them instead.", 409);
    return failure(error, "update the payee");
  }
};
