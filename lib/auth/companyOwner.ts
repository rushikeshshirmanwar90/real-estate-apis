import { NextRequest } from "next/server";
import { AuthError, getSession, type UserSession } from "@/lib/auth/session";

/**
 * Account types that manage a company from the owner portal:
 * - clients / users: the company owner (the Client record itself)
 * - admin:           a company admin (Admin record with a clientId)
 * Staff and customers are refused.
 */
export const COMPANY_MANAGER_TYPES = ["clients", "users", "admin"];

export interface CompanyManagerSession extends UserSession {
  /** The company (Client _id) this account manages */
  clientId: string;
}

/** Authenticates a company owner/admin. Throws AuthError otherwise. */
export const getCompanyManagerSession = async (
  req: NextRequest
): Promise<CompanyManagerSession> => {
  const session = await getSession(req, ["user"]);
  if (session.kind !== "user" || !COMPANY_MANAGER_TYPES.includes(session.userType)) {
    throw new AuthError("Only company owners and admins can manage the company profile", 403);
  }
  const clientId = session.clientIds[0];
  if (!clientId) {
    throw new AuthError("No company is linked to this account. Please contact support.", 403);
  }
  return { ...session, clientId };
};
