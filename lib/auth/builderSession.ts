import { NextRequest, NextResponse } from "next/server";
import { COMPANY_MANAGER_TYPES } from "@/lib/auth/companyOwner";
import { authErrorResponse, clientAccessError, getSession, projectAccessError, type Session, type UserSession } from "@/lib/auth/session";
import connect from "@/lib/db";
import { loadProjectSite, type ProjectSite } from "@/lib/services/marketplace";
import { errorResponse } from "@/lib/utils/api-response";

/** A signed-in builder-company account with access to the clientId it named. */
export type CompanySession = UserSession & { clientId: string };

/**
 * For builder routes that name a company (clientId in the query or body).
 * manage: true limits it to the company owner and admins (not staff).
 * Vendors and customers have no clientIds, so they are always refused.
 */
export const requireCompany = async (
  req: NextRequest,
  clientId: unknown,
  opts: { manage?: boolean } = {}
): Promise<CompanySession | Response> => {
  let session;
  try {
    session = await getSession(req, ["user"]);
  } catch (error) {
    return authErrorResponse(error);
  }
  if (session.kind !== "user") return errorResponse("Sign in to the Xsite app", 403);
  const denied = clientAccessError(session, clientId);
  if (denied) return denied;
  if (opts.manage && !COMPANY_MANAGER_TYPES.includes(session.userType)) {
    return errorResponse("Only the company owner or an admin can do this", 403);
  }
  return { ...session, clientId: String(clientId) };
};

/**
 * For marketplace routes (plan step 16): any signed-in account with access to the
 * project (owner, admin or its staff; super-admin and partners too). Vendors have
 * no projects, so they are refused. Returns the project's site.
 */
export const requireProjectSite = async (
  req: NextRequest,
  projectId: unknown
): Promise<{ session: Session; site: ProjectSite } | Response> => {
  let session: Session;
  try {
    session = await getSession(req);
  } catch (error) {
    return authErrorResponse(error);
  }
  const denied = await projectAccessError(session, projectId);
  if (denied) return denied;
  if (typeof projectId !== "string" || !/^[a-f0-9]{24}$/i.test(projectId)) return errorResponse("A valid projectId is required", 400);
  await connect();
  const site = await loadProjectSite(projectId);
  if (!site) return errorResponse("Project not found", 404);
  return { session, site };
};

/** The shape of the site in marketplace answers */
export const siteJson = (site: { projectId: string; name: string; city: string | null; point: [number, number] | null }) => ({
  projectId: site.projectId,
  name: site.name,
  city: site.city,
  pinned: !!site.point,
});

/** 409 telling the app to ask the builder to pin the site */
export const needsLocation = () =>
  NextResponse.json(
    {
      success: false,
      code: "needs_location",
      message: "Pin the site location once so we can find shops that deliver there.",
    },
    { status: 409 }
  );

/**
 * For builder order routes (plan steps 17-21): any account of a builder company
 * (owner, admin or staff). Vendors and customers have no clientIds, so they are
 * refused. Per-company checks are done by the route.
 */
export const requireBuilder = async (req: NextRequest): Promise<UserSession | Response> => {
  let session: Session;
  try {
    session = await getSession(req, ["user"]);
  } catch (error) {
    return authErrorResponse(error);
  }
  if (session.kind !== "user" || session.clientIds.length === 0) {
    return errorResponse("Sign in with your company account to order material", 403);
  }
  return session;
};

/** ServiceError → JSON response with message, code, field and details */
export const serviceErrorResponse = (e: { status: number; message: string; code?: string; field?: string; details?: Record<string, unknown> }) =>
  NextResponse.json(
    { success: false, message: e.message, ...(e.code ? { code: e.code } : {}), ...(e.field ? { field: e.field } : {}), ...(e.details ? { details: e.details } : {}) },
    { status: e.status }
  );
