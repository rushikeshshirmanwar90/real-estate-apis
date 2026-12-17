// GET /api/payees?clientId=&type=vendor|contractor&q=&projectId=&page=&limit=
// Vendors or contractors with their balances (payments plan, Step 12). Amounts are whole paise.
// The owner and admins see all; a partner the payees with bills or payments on their sites (their
// balances count those sites only); staff with manageContractors the contractors; a contractor himself.
import { NextRequest } from "next/server";
import { moneyAccess } from "@/lib/services/money/access";
import { listPayees } from "@/lib/services/money/queries";
import { authorize, bad, failure, validId } from "@/lib/services/money/routeHelpers";
import { errorResponse, successResponse } from "@/lib/utils/api-response";

export const GET = async (req: NextRequest) => {
  const auth = await authorize(req);
  if (auth.denied) return auth.denied;
  try {
    const { searchParams } = new URL(req.url);
    const clientId = searchParams.get("clientId");
    if (!validId(clientId)) return bad("A valid clientId is required");
    const rawType = searchParams.get("type") || undefined;
    if (rawType && rawType !== "vendor" && rawType !== "contractor") return bad("type must be vendor or contractor");
    const type = rawType as "vendor" | "contractor" | undefined;
    const projectId = searchParams.get("projectId") || undefined;
    if (projectId && !validId(projectId)) return bad("projectId is not valid");

    const { access, denied } = await moneyAccess(auth.session, clientId);
    if (denied) return denied;
    if (projectId && !access.admin && !access.parts.some((p) => p.sites === "all" || p.sites.includes(projectId))) {
      return errorResponse("You are not allowed to see this site's payments.", 403);
    }
    const data = await listPayees(access, clientId, {
      type, projectId, q: searchParams.get("q") ?? undefined, sort: searchParams.get("sort") === "due" ? "due" : "name", page: searchParams.get("page"), limit: searchParams.get("limit"),
    });
    return successResponse(data, "Payees retrieved successfully");
  } catch (error) {
    return failure(error, "get payees");
  }
};
