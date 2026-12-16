import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { serviceErrorResponse } from "@/lib/auth/builderSession";
import { invalidIdError, readJsonObject, requireVendor } from "@/lib/auth/vendorSession";
import { respondToRequest } from "@/lib/services/vendorLinks";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

/**
 * POST /api/vendor/links/[id]/respond  { accept: boolean }
 * The shop accepts a builder's request (the builder can then order) or declines
 * it. The builder's admins get a push either way.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await requireVendor(req);
  if (session instanceof Response) return session;
  const { id } = await params;
  const bad = invalidIdError(id, "Request");
  if (bad) return bad;

  const body = await readJsonObject(req);
  if (!body || typeof body.accept !== "boolean") return errorResponse("Send { accept: true } or { accept: false }", 400);

  try {
    await connect();
    const result = await respondToRequest({ vendorId: session.vendorId, linkId: id, accept: body.accept });
    if (!result.ok) return serviceErrorResponse(result);
    return successResponse(
      { linkId: id, connection: result.connection },
      result.connection === "connected" ? `${result.name} can now order from you` : "Request declined"
    );
  } catch (error) {
    logger.error("POST /api/vendor/links/[id]/respond error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to answer the request", 500, error);
  }
}
