// lib/auth/vendor.ts
// Auth for /api/vendor/* routes (Xsite-Vendor-Plan.md). The shop is always taken
// from the login token, never from the request.
import { authErrorResponse, getSession, vendorOnlyError, type UserSession } from "@/lib/auth/session";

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
