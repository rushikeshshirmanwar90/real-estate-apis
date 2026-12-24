import { NextRequest } from "next/server";
import { authErrorResponse } from "@/lib/auth/session";
import { getCompanyManagerSession } from "@/lib/auth/companyOwner";
import { hubRequest, whatsappAllowed } from "@/lib/services/waHub";
import { successResponse } from "@/lib/utils/api-response";

// GET /api/portal/whatsapp/status
// { enabled: false } when this company can't send, so the portal hides the buttons.
export const GET = async (req: NextRequest) => {
  let session;
  try {
    session = await getCompanyManagerSession(req);
  } catch (error) {
    return authErrorResponse(error);
  }
  if (!whatsappAllowed(session.clientId)) return successResponse({ enabled: false });
  try {
    return successResponse({ enabled: true, ...(await hubRequest<object>("/status")) });
  } catch (error) {
    return successResponse({ enabled: true, connected: false, error: (error as Error).message });
  }
};
