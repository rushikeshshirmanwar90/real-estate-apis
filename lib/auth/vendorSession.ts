import { NextRequest } from "next/server";
import { Types } from "mongoose";
import { authErrorResponse, getSession, vendorOnlyError, type UserSession } from "@/lib/auth/session";
import { errorResponse } from "@/lib/utils/api-response";

/** A signed-in vendor whose shop isn't suspended; vendorId is always set. */
export type VendorSession = UserSession & { vendorId: string };

/**
 * For /api/vendor/* routes: the vendor session, or the response to send back.
 * The vendor is always taken from the login token, never from the request.
 */
export const requireVendor = async (req: NextRequest): Promise<VendorSession | Response> => {
  let session;
  try {
    session = await getSession(req, ["user"]);
  } catch (error) {
    return authErrorResponse(error);
  }
  return vendorOnlyError(session) ?? (session as VendorSession);
};

/** 404 for an id that can't be a Mongo id, so it never reaches a query. */
export const invalidIdError = (id: unknown, what = "Product"): Response | null =>
  typeof id === "string" && Types.ObjectId.isValid(id) ? null : errorResponse(`${what} not found`, 404);

/** Reads a JSON object body, or null when the body isn't one. */
export const readJsonObject = async (req: Request): Promise<Record<string, unknown> | null> => {
  try {
    const body = await req.json();
    return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

/** page (from 1) and limit from the query string, with a default and a maximum limit. */
export const pageParams = (params: URLSearchParams, defaultLimit = 50, maxLimit = 100) => {
  const page = Math.max(1, Math.floor(Number(params.get("page")) || 1));
  const limit = Math.min(maxLimit, Math.max(1, Math.floor(Number(params.get("limit")) || defaultLimit)));
  return { page, limit, skip: (page - 1) * limit };
};
