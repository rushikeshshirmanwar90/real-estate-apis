import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { checkValidClient, authStatus } from "@/lib/auth";
import { loadSectionContext, sectionPhaseNames } from "@/lib/services/customerUpdates";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

// GET /api/customer-updates/recipients?sectionId=
// For the compose screen: who can receive an update for this building/house (linked buyers
// only) and the tracker's phase names for the optional phase tag.
export const GET = async (req: NextRequest) => {
  let session;
  try {
    session = await checkValidClient(req, ["user", "superadmin"]);
  } catch (error) {
    return errorResponse(error instanceof Error ? error.message : "Unauthorized", authStatus(error));
  }

  try {
    await connect();
    const loaded = await loadSectionContext(session, new URL(req.url).searchParams.get("sectionId"));
    if ("error" in loaded) return loaded.error;
    const { ctx } = loaded;

    const owners = [...ctx.owners].sort(
      (a, b) => (a.floorNumber ?? 0) - (b.floorNumber ?? 0) || String(a.unitNumber).localeCompare(String(b.unitNumber), undefined, { numeric: true }),
    );

    return successResponse(
      {
        sectionId: String(ctx.building._id),
        sectionName: ctx.sectionName,
        sectionKind: ctx.kind,
        projectId: String(ctx.project._id),
        projectName: ctx.project.name || "",
        owners,
        ownerCount: new Set(owners.map((o) => o.customerId)).size,
        phaseNames: await sectionPhaseNames(String(ctx.building._id)),
      },
      "Recipients",
    );
  } catch (error: unknown) {
    logger.error("GET /api/customer-updates/recipients error", {
      error: error instanceof Error ? error.message : String(error),
    });
    return errorResponse("Failed to load recipients", 500, error);
  }
};
