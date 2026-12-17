// GET /api/payments/other-costs?clientId=&projectId=&from=&to=&page=&limit=
// Equipment and other costs, for the Paid list. Read only: they are paid on the day they are
// entered (decision P5). Owner, admins and partners (their own sites); not contractors.
import { NextRequest } from "next/server";
import { moneyAccess } from "@/lib/services/money/access";
import { otherCosts } from "@/lib/services/money/queries";
import { authorize, bad, failure, parseDate, validId } from "@/lib/services/money/routeHelpers";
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
    const from = parseDate(searchParams.get("from"));
    const to = parseDate(searchParams.get("to"), true);
    if (from === null || to === null) return bad("from and to must be dates");

    const { access, denied } = await moneyAccess(auth.session, clientId);
    if (denied) return denied;
    // Equipment and other costs belong to the site, not to a contractor
    const vendorPart = access.parts.find((p) => p.type === "vendor");
    if (!vendorPart || access.ownOnly) return errorResponse("You are not allowed to see this.", 403);
    if (projectId && vendorPart.sites !== "all" && !vendorPart.sites.includes(projectId)) {
      return errorResponse("You are not allowed to see this site's costs.", 403);
    }
    const data = await otherCosts(clientId, vendorPart.sites, { projectId, from, to, page: searchParams.get("page"), limit: searchParams.get("limit") });
    return successResponse(data, "Other costs retrieved successfully");
  } catch (error) {
    return failure(error, "get other costs");
  }
};
