// lib/auth/customer.ts
// Auth for routes that flat/house buyers (LoginUser.userType "customer") call from the xsite app.
// Customers only ever read their own data, resolved from their token, never from a query param.
import { checkValidClient } from "@/lib/auth";
import { AuthError, type UserSession } from "@/lib/auth/session";

export interface CustomerSession extends UserSession {
  customerId: string;
  customerClientId: string | null;
}

/**
 * Authenticates the request as a signed-in customer.
 * Throws AuthError: 401 for a missing/invalid token, 403 for any other account type,
 * 404 when the login has no Customer record. Use authStatus(error) for the HTTP status.
 */
export const requireCustomer = async (req: Request): Promise<CustomerSession> => {
  const session = await checkValidClient(req, ["user"]);
  if (session.kind !== "user" || session.userType !== "customer") {
    throw new AuthError("This route is only available to customers", 403);
  }
  if (!session.customerId) {
    throw new AuthError("Customer account not found. Please contact your builder.", 404);
  }
  return session as CustomerSession;
};
