import { NextRequest } from "next/server";
import { authErrorResponse } from "@/lib/auth/session";
import { HubError, getWhatsAppSession, hubRequest } from "@/lib/services/waHub";
import { errorResponse, successResponse } from "@/lib/utils/api-response";

// GET /api/portal/whatsapp/sends/[id]: progress of a send started from the portal
export const GET = async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  let session;
  try {
    session = await getWhatsAppSession(req);
  } catch (error) {
    return authErrorResponse(error);
  }
  try {
    const id = encodeURIComponent((await params).id);
    return successResponse(await hubRequest<object>(`/campaigns/${id}?clientId=${session.clientId}`));
  } catch (error) {
    if (error instanceof HubError) return errorResponse(error.message, error.status);
    throw error;
  }
};
