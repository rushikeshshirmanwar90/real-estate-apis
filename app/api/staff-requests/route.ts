import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { COMPANY_MANAGER_TYPES, getCompanyManagerSession, type CompanyManagerSession } from "@/lib/auth/companyOwner";
import { authErrorResponse, getSession, type Session } from "@/lib/auth/session";
import { Client } from "@/lib/models/super-admin/Client";
import { Staff } from "@/lib/models/users/Staff";
import { StaffRequest } from "@/lib/models/Xsite/StaffRequest";
import { companyRequests, isId, notifyStaffAsked, staffRequests } from "@/lib/services/staffRequests";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";
import { hitRateLimit } from "@/lib/utils/rateLimit";

// GET  /api/staff-requests   owner/admin: requests their company sent
//                            staff: requests waiting for their answer
// POST /api/staff-requests   { staffId }  owner/admin asks a staff member to join

export const GET = async (req: NextRequest) => {
  let session: Session;
  try {
    session = await getSession(req, ["user"]);
  } catch (error) {
    return authErrorResponse(error);
  }
  if (session.kind !== "user") return errorResponse("You don't have permission for this action", 403);

  try {
    await connect();
    if (session.userType === "staff") {
      return successResponse(session.userId ? await staffRequests(session.userId) : []);
    }
    if (COMPANY_MANAGER_TYPES.includes(session.userType) && session.clientIds[0]) {
      return successResponse(await companyRequests(session.clientIds[0]));
    }
    return errorResponse("You don't have permission for this action", 403);
  } catch (error: unknown) {
    logger.error("GET /api/staff-requests error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to load requests", 500, error);
  }
};

export const POST = async (req: NextRequest) => {
  let session: CompanyManagerSession;
  try {
    session = await getCompanyManagerSession(req);
  } catch (error) {
    return authErrorResponse(error);
  }

  try {
    const { staffId } = await req.json().catch(() => ({}));
    if (!isId(staffId)) return errorResponse("Choose a staff member to add.", 400);

    await connect();
    const [staff, client] = (await Promise.all([
      Staff.findById(staffId).select("clients.clientId").lean(),
      Client.findById(session.clientId).select("name").lean(),
    ])) as unknown as [{ clients?: { clientId: string }[] } | null, { name: string } | null];
    if (!staff) return errorResponse("Staff member not found.", 404);
    if (!client) return errorResponse("Company not found.", 404);
    if ((staff.clients ?? []).some((c) => String(c.clientId) === session.clientId)) {
      return errorResponse("This person is already on your team.", 409);
    }

    // Asking again after a "no" is fine, but not over and over
    const limit = await hitRateLimit(`staff-request:${session.clientId}:${staffId}`, 3, 86400);
    if (!limit.allowed) return errorResponse("You've asked this person several times today. Please try again tomorrow.", 429);

    // The unique index only holds once it is built, so make sure it is
    await StaffRequest.init();
    let request;
    try {
      request = await StaffRequest.create({ clientId: session.clientId, staffId, requestedBy: session.loginUserId });
    } catch (error) {
      if ((error as { code?: number })?.code === 11000) {
        return errorResponse("You've already sent this person a request.", 409);
      }
      throw error;
    }
    await notifyStaffAsked(staffId, client.name);
    return successResponse({ _id: String(request._id), status: request.status }, "Request sent", 201);
  } catch (error: unknown) {
    logger.error("POST /api/staff-requests error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to send the request", 500, error);
  }
};
