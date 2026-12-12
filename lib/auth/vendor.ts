// lib/auth/vendor.ts
// Auth for /api/vendor/* routes (Xsite-Vendor-Plan.md). The shop is always taken
// from the login token, never from the request.
import { authErrorResponse, getSession, vendorOnlyError, type UserSession } from "@/lib/auth/session";
import { errorResponse } from "@/lib/utils/api-response";

export type VendorSession = UserSession & { vendorId: string };

/**
 * A signed-in vendor whose shop exists and isn't suspended, or the error response
 * to send back (401 no/invalid token, 403 not a vendor or suspended).
 */
export const requireVendor = async (req: Request): Promise<VendorSession | Response> => {
  let session;
  try {
    session = await getSession(req, ["user"]);
  } catch (error) {
    return authErrorResponse(error);
  }
  return vendorOnlyError(session) ?? (session as VendorSession);
};

/**
 * For routes both sides use (supplier links, step 14): a signed-in vendor, or a
 * builder account (company owner or staff). Customers are refused. Builders
 * still need clientAccessError for the company they act for; `canManage` is
 * true only for the company owner (decision 12 Dec 2026: staff see suppliers
 * but can't change them).
 */
export type LinkCaller =
  | { side: "vendor"; session: VendorSession; vendorId: string }
  | { side: "builder"; session: UserSession; canManage: boolean };

export const requireLinkCaller = async (req: Request): Promise<LinkCaller | Response> => {
  let session;
  try {
    session = await getSession(req, ["user"]);
  } catch (error) {
    return authErrorResponse(error);
  }
  if (session.kind !== "user") return errorResponse("Only builders and shops can do this", 403);
  if (session.userType === "vendor") {
    const denied = vendorOnlyError(session);
    if (denied) return denied;
    const vendor = session as VendorSession;
    return { side: "vendor", session: vendor, vendorId: vendor.vendorId };
  }
  if (session.userType === "customer" || !session.clientIds.length) {
    return errorResponse("Only builders and shops can do this", 403);
  }
  return { side: "builder", session, canManage: session.userType !== "staff" };
};
