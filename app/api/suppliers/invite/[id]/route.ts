import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { requireCompany } from "@/lib/auth/builderSession";
import { invalidIdError } from "@/lib/auth/vendorSession";
import { cancelInvite } from "@/lib/services/vendorLinks";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

/** DELETE /api/suppliers/invite/[id]?clientId= — cancels a pending invite (owner and admins). */
export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await requireCompany(req, req.nextUrl.searchParams.get("clientId"), { manage: true });
  if (session instanceof Response) return session;
  const bad = invalidIdError(id, "Invite");
  if (bad) return bad;

  try {
    await connect();
    const cancelled = await cancelInvite(session.clientId, id);
    if (!cancelled) return errorResponse("Invite not found", 404);
    return successResponse({ _id: id }, "Invite cancelled");
  } catch (error) {
    logger.error("DELETE /api/suppliers/invite/[id] error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to cancel the invite", 500, error);
  }
}
