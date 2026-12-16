import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { requireCompany, serviceErrorResponse } from "@/lib/auth/builderSession";
import { invalidIdError, readJsonObject } from "@/lib/auth/vendorSession";
import { hitRateLimit } from "@/lib/utils/rateLimit";
import { accountName } from "@/lib/services/orderService";
import { cancelConnectionRequest, requestConnection } from "@/lib/services/vendorLinks";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

const REQUESTS_PER_DAY = 50;

/**
 * POST /api/suppliers/[vendorId]/connect  { clientId, note? }
 * Ask a shop to connect, so the company can order from it. The shop accepts or
 * declines in its Customers tab. Safe to repeat. Owner and admins only.
 * → { connection: "requested" | "connected", already }
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ vendorId: string }> }) {
  const { vendorId } = await params;
  const body = await readJsonObject(req);
  if (!body) return errorResponse("Send the request as a JSON object", 400);

  const session = await requireCompany(req, body.clientId, { manage: true });
  if (session instanceof Response) return session;
  const bad = invalidIdError(vendorId, "Shop");
  if (bad) return bad;

  try {
    const limit = await hitRateLimit(`supplier-connect:${session.clientId}`, REQUESTS_PER_DAY, 24 * 60 * 60);
    if (!limit.allowed) return errorResponse("Too many requests today. Please try again tomorrow.", 429);

    await connect();
    const result = await requestConnection({
      clientId: session.clientId,
      vendorId,
      byUserId: session.loginUserId,
      byName: await accountName(session),
      note: body.note,
    });
    if (!result.ok) return serviceErrorResponse(result);
    return successResponse({ vendorId, connection: result.connection, already: result.already }, result.message);
  } catch (error) {
    logger.error("POST /api/suppliers/[vendorId]/connect error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to send the request", 500, error);
  }
}

/**
 * DELETE /api/suppliers/[vendorId]/connect?clientId=
 * Take back a request the shop hasn't answered yet. Owner and admins only.
 */
export async function DELETE(req: NextRequest, { params }: { params: Promise<{ vendorId: string }> }) {
  const { vendorId } = await params;
  const session = await requireCompany(req, req.nextUrl.searchParams.get("clientId"), { manage: true });
  if (session instanceof Response) return session;
  const bad = invalidIdError(vendorId, "Shop");
  if (bad) return bad;

  try {
    await connect();
    const cancelled = await cancelConnectionRequest(session.clientId, vendorId);
    if (!cancelled) return errorResponse("There's no waiting request to take back", 409);
    return successResponse({ vendorId, connection: "none" }, "Request taken back");
  } catch (error) {
    logger.error("DELETE /api/suppliers/[vendorId]/connect error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to take back the request", 500, error);
  }
}
