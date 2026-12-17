// GET /api/payments/overview?clientId=&projectId=
// What you owe, what is overdue, what falls due in the next 7 days, and what was paid this month
// (payments plan, Step 12). Amounts are whole paise. Only the owner, admins, partners (their own
// sites) and staff with manageContractors (contractors only) can read it.
import { NextRequest } from "next/server";
import { overview } from "@/lib/services/money/queries";
import { authorize, bad, failure, validId } from "@/lib/services/money/routeHelpers";
import { moneyAccess } from "@/lib/services/money/access";
import { errorResponse, successResponse } from "@/lib/utils/api-response";

export const GET = async (req: NextRequest) => {
  const auth = await authorize(req);
  if (auth.denied) return auth.denied;
  try {
    const { searchParams } = new URL(req.url);
    const clientId = searchParams.get("clientId");
    const projectId = searchParams.get("projectId") || undefined;
    if (!validId(clientId)) return bad("A valid clientId is required");
    if (projectId && !validId(projectId)) return bad("projectId is not valid");

    const { access, denied } = await moneyAccess(auth.session, clientId);
    if (denied) return denied;
    if (access.ownOnly) return errorResponse("You are not allowed to see this.", 403);
    if (projectId && !access.admin && !access.parts.some((p) => p.sites === "all" || p.sites.includes(projectId))) {
      return errorResponse("You are not allowed to see this site's payments.", 403);
    }
    return successResponse(await overview(access, clientId, projectId), "Payments overview retrieved successfully");
  } catch (error) {
    return failure(error, "get the payments overview");
  }
};
