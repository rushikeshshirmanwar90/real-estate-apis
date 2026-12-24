import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { COMPANY_MANAGER_TYPES } from "@/lib/auth/companyOwner";
import { authErrorResponse, getSession, type Session } from "@/lib/auth/session";
import { StaffRequest } from "@/lib/models/Xsite/StaffRequest";
import { acceptRequest, isId, notifyCompanyAnswered } from "@/lib/services/staffRequests";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

const CLOSED = "This request is no longer open.";

// PATCH /api/staff-requests/:id   { action }
//   "accept" | "decline"   the staff member it was sent to
//   "cancel"               the owner/admin of the company that sent it
export const PATCH = async (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => {
  let session: Session;
  try {
    session = await getSession(req, ["user"]);
  } catch (error) {
    return authErrorResponse(error);
  }
  if (session.kind !== "user") return errorResponse("You don't have permission for this action", 403);

  try {
    const { id } = await ctx.params;
    const { action } = await req.json().catch(() => ({}));
    if (!isId(id)) return errorResponse("Request not found.", 404);
    if (!["accept", "decline", "cancel"].includes(action)) return errorResponse("Unknown action.", 400);
    await connect();

    if (action === "cancel") {
      const clientId = session.clientIds[0];
      if (!COMPANY_MANAGER_TYPES.includes(session.userType) || !clientId) {
        return errorResponse("Only the owner or an admin can cancel a request.", 403);
      }
      const done = await StaffRequest.updateOne({ _id: id, clientId, status: "pending" }, { $set: { status: "cancelled", respondedAt: new Date() } });
      return done.modifiedCount ? successResponse({ _id: id, status: "cancelled" }, "Request cancelled") : errorResponse(CLOSED, 409);
    }

    if (session.userType !== "staff" || !session.userId) {
      return errorResponse("Only the staff member can answer this request.", 403);
    }
    if (action === "accept") {
      const joined = await acceptRequest(id, session.userId);
      if (!joined) return errorResponse(CLOSED, 409);
      await notifyCompanyAnswered(joined.clientId, session.userId, true);
      return successResponse({ _id: id, status: "accepted", ...joined }, "You joined the team");
    }
    const declined = await StaffRequest.findOneAndUpdate(
      { _id: id, staffId: session.userId, status: "pending" },
      { $set: { status: "declined", respondedAt: new Date() } }
    ).lean();
    if (!declined) return errorResponse(CLOSED, 409);
    await notifyCompanyAnswered(String(declined.clientId), session.userId, false);
    return successResponse({ _id: id, status: "declined" }, "Request declined");
  } catch (error: unknown) {
    logger.error("PATCH /api/staff-requests error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to update the request", 500, error);
  }
};
