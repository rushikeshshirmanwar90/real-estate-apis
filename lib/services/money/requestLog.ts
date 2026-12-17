// Makes a route that writes money safe against a request sent twice (plan step 9).
// The app sends `requestId` in the JSON body (or the `x-request-id` header).
//   - same requestId again, first one finished: its answer is repeated, nothing runs
//   - first one still running: 409 "still being saved"; the app retries the same requestId
//   - first one answered 4xx: it saved nothing, so the requestId may be used again
//   - first one crashed or answered 5xx: it may have saved money, so a repeat is
//     stopped with 409 until the user checks the list and starts a new request
// Requests without a requestId (old apps) run as before.
import { createHash } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import connect from "@/lib/db";
import { MoneyRequest } from "@/lib/models/Xsite/MoneyRequest";

type Handler<C> = (req: NextRequest, ctx?: C) => Promise<Response>;

// A request still "pending" after this long was cut off (a crash): it may have saved money
const STALE_PENDING_MS = 5 * 60 * 1000;

const callerHashOf = (req: NextRequest) =>
  createHash("sha256")
    .update(`${req.headers.get("authorization") ?? ""}|${req.headers.get("cookie") ?? ""}`)
    .digest("hex");

const isDuplicateKey = (error: unknown) => (error as { code?: number } | null)?.code === 11000;

async function readIds(req: NextRequest): Promise<{ requestId?: string; scope: string }> {
  let body: Record<string, unknown> = {};
  try {
    const parsed = await req.clone().json();
    // A purchase may send a list of materials: the first one carries the requestId
    const first = Array.isArray(parsed) ? parsed[0] : parsed;
    if (first && typeof first === "object") body = first as Record<string, unknown>;
  } catch {
    // not JSON: nothing to look for in the body
  }
  const raw = body.requestId ?? req.headers.get("x-request-id");
  const requestId = typeof raw === "string" && raw.trim() && raw.trim().length <= 100 ? raw.trim() : undefined;
  // Routes whose body names none of these (contract work bills) are scoped by their own path
  const scope = String(body.clientId ?? body.contractorId ?? body.projectId ?? new URL(req.url).pathname);
  return { requestId, scope };
}

const answer = (message: string, status: number, extra: Record<string, unknown> = {}) =>
  NextResponse.json({ success: false, error: message, message, ...extra }, { status });

export function withRequestId<C = unknown>(route: string, handler: (req: NextRequest, ctx: C) => Promise<Response>): Handler<C> {
  return async (req, ctx) => {
    const { requestId, scope } = await readIds(req);
    if (!requestId) return handler(req, ctx as C);

    await connect();
    const key = { scope, route, requestId };
    const callerHash = callerHashOf(req);
    try {
      await MoneyRequest.create({ ...key, callerHash, state: "pending" });
    } catch (error) {
      if (!isDuplicateKey(error)) throw error;
      const earlier = await MoneyRequest.findOne(key).lean();
      if (earlier && earlier.callerHash !== callerHash) {
        // The answer holds amounts: it goes only to the sign-in that sent the first request
        return answer("This request id was already used by another sign-in.", 409, { code: "REQUEST_OTHER_SESSION" });
      }
      const cutOff = earlier?.state === "pending" && Date.now() - new Date(earlier.createdAt).getTime() > STALE_PENDING_MS;
      if (earlier?.state === "done") {
        return new NextResponse(earlier.responseBody ?? "", {
          status: earlier.statusCode ?? 200,
          headers: { "content-type": earlier.contentType ?? "application/json", "x-idempotent-replay": "true" },
        });
      }
      if (earlier?.state === "unknown" || cutOff) {
        return answer(
          "The first try failed and may have been saved. Check the payment list before sending it again.",
          409,
          { code: "REQUEST_UNKNOWN" }
        );
      }
      return answer("This request is still being saved. Try again in a moment.", 409, { code: "REQUEST_IN_PROGRESS" });
    }

    let response: Response;
    try {
      response = await handler(req, ctx as C);
    } catch (error) {
      await MoneyRequest.updateOne(key, { $set: { state: "unknown" } });
      throw error;
    }

    if (response.status >= 500) {
      await MoneyRequest.updateOne(key, { $set: { state: "unknown" } });
    } else if (response.status >= 400) {
      await MoneyRequest.deleteOne(key); // nothing was saved: the same requestId may be sent again
    } else {
      const responseBody = await response.clone().text();
      await MoneyRequest.updateOne(key, {
        $set: {
          state: "done",
          statusCode: response.status,
          contentType: response.headers.get("content-type") ?? "application/json",
          responseBody,
        },
      });
    }
    return response;
  };
}
