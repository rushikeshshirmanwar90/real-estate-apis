// Shared by the payments, payees and bills routes (plan Step 12).
import { NextRequest, NextResponse } from "next/server";
import { Types } from "mongoose";
import { authStatus, checkValidClient, type Session } from "@/lib/auth";
import { canAccessClient } from "@/lib/auth/session";
import { basicDenied, moneyAccess, type MoneyAccess } from "./access";
import { MoneyError } from "./index";
import { errorResponse } from "@/lib/utils/api-response";

export type Authed = { session: Session; denied?: undefined } | { session?: undefined; denied: NextResponse };

/** Signs the caller in. Only the owner, admins and staff can ever get further */
export async function authorize(req: NextRequest): Promise<Authed> {
  try {
    const session = await checkValidClient(req, ["user", "superadmin"]);
    const wrong = basicDenied(session);
    return wrong ? { denied: wrong } : { session };
  } catch (error) {
    return {
      denied: NextResponse.json({ success: false, message: error instanceof Error ? error.message : "Unauthorized" }, { status: authStatus(error) }),
    };
  }
}

/** For a record found by id: the caller must belong to its company (404 otherwise, so ids of others stay secret), then get access */
export async function accessForRecord(
  session: Session,
  clientId: unknown
): Promise<{ access: MoneyAccess; denied?: undefined } | { access?: undefined; denied: NextResponse }> {
  if (!canAccessClient(session, clientId)) return { denied: errorResponse("Not found.", 404) };
  return moneyAccess(session, clientId);
}

export const validId = (v: unknown): v is string => typeof v === "string" && Types.ObjectId.isValid(v);

export const bad = (message: string) => errorResponse(message, 400);

/** MoneyError → its status; anything else → 500 */
export function failure(error: unknown, what: string): NextResponse {
  if (error instanceof MoneyError) return errorResponse(error.message, error.status);
  if ((error as { name?: string } | null)?.name === "TransactionsUnavailableError") {
    return errorResponse("Payments need the database to be set up for transactions. Try again later.", 503);
  }
  console.error(`${what} error:`, error);
  return errorResponse(`Failed to ${what}`, 500, error);
}

export async function readBody(req: NextRequest): Promise<Record<string, unknown> | null> {
  try {
    const body = await req.json();
    return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** "2026-01-31" or a full date; undefined when empty; null when it isn't a date. `endOfDay` makes a plain date cover the whole day */
export function parseDate(value: unknown, endOfDay = false): Date | undefined | null {
  if (value === undefined || value === null || value === "") return undefined;
  const text = String(value);
  const date = new Date(text);
  if (Number.isNaN(+date)) return null;
  if (endOfDay && /^\d{4}-\d{2}-\d{2}$/.test(text)) date.setUTCHours(23, 59, 59, 999);
  return date;
}
