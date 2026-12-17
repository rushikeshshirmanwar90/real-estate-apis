// GET /api/material/purchases?clientId=&projectId=&name=&unit=&specs=
// One material's vendors on one site: quantity, amount, paid and due for each,
// and every purchase (payments plan, Step 6). Read only.
//
// Who sees what (payments plan, "Who can do what"):
// - the owner and admins, and an active partner on this site: everything
// - other staff: vendor names, quantities and dates, no amounts, rates or bill photos
// - a contractor or a shop: refused
import { NextRequest, NextResponse } from "next/server";
import { Types } from "mongoose";
import { authStatus, checkValidClient, type Session } from "@/lib/auth";
import { scopeAccessError } from "@/lib/auth/session";
import { isContractorStaff, isOwnerOrAdmin } from "@/lib/auth/contractorAccess";
import connect from "@/lib/db";
import { Projects } from "@/lib/models/Project";
import { MaterialActivity } from "@/lib/models/Xsite/materials-activity";
import { PaymentCommitment } from "@/lib/models/Xsite/PaymentCommitment";
import { buildMaterialPurchases, type LogPurchase, type PurchasesView } from "@/lib/services/materialPurchases";
import type { StoredProject } from "@/lib/services/materialStock";
import { isStaffActivePartnerOnProject } from "@/lib/services/partnershipService";
import { errorResponse, successResponse } from "@/lib/utils/api-response";

const bad = (message: string) => NextResponse.json({ success: false, message }, { status: 400 });

/** "full", "names", or null when the caller may not see this at all */
async function viewFor(session: Session, projectId: string): Promise<PurchasesView | null> {
  if (isOwnerOrAdmin(session)) return "full";
  if (session.kind !== "user" || session.userType !== "staff" || !session.userId) return null;
  if (await isStaffActivePartnerOnProject(session.userId, projectId)) return "full";
  if (await isContractorStaff(session.userId)) return null;
  return "names";
}

export const GET = async (req: NextRequest) => {
  let session: Session;
  try {
    session = await checkValidClient(req, ["user", "superadmin"]);
  } catch (error) {
    return NextResponse.json(
      { success: false, message: error instanceof Error ? error.message : "Unauthorized" },
      { status: authStatus(error) }
    );
  }

  try {
    const { searchParams } = new URL(req.url);
    const projectId = searchParams.get("projectId") || "";
    const clientId = searchParams.get("clientId") || "";
    const name = (searchParams.get("name") || "").trim();
    const unit = (searchParams.get("unit") || "").trim();
    if (!Types.ObjectId.isValid(projectId) || !Types.ObjectId.isValid(clientId)) return bad("Valid projectId and clientId are required");
    if (!name || !unit) return bad("name and unit are required");

    let specs: Record<string, unknown> = {};
    const rawSpecs = searchParams.get("specs");
    if (rawSpecs) {
      try {
        const parsed = JSON.parse(rawSpecs);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return bad("specs must be an object");
        specs = parsed;
      } catch {
        return bad("specs must be valid JSON");
      }
    }

    const denied = await scopeAccessError(session, { clientId, projectId });
    if (denied) return denied;

    await connect();
    const view = await viewFor(session, projectId);
    if (!view) return errorResponse("You can't see this material's purchases.", 403);

    const project = (await Projects.findOne({ _id: new Types.ObjectId(projectId), clientId: new Types.ObjectId(clientId) })
      .select("MaterialAvailable")
      .lean()) as StoredProject | null;
    if (!project) return errorResponse("Project not found or access denied", 404);

    const material = { name, unit, specs };
    const batches = (project.MaterialAvailable || []).filter(
      (b) => String(b.name || "").trim().toLowerCase() === name.toLowerCase()
    );

    // Purchases from the activity log (Step 10 changes this source to Bill)
    const activities = (await MaterialActivity.find({ projectId, clientId, activity: "imported", "materials.name": { $regex: `^\\s*${escapeRegExp(name)}\\s*$`, $options: "i" } })
      .select("date materials.name materials.unit materials.specs materials.contractor_name materials.qnt materials.perUnitCost materials.totalCost materials.billingDate materials.billImages billImages")
      .lean()) as any[];
    const log: LogPurchase[] = activities.flatMap((a) =>
      (a.materials || []).map((m: any) => ({
        ...m,
        date: a.date,
        // One bill normally covers the whole purchase and is kept on the activity
        billImages: m.billImages?.length ? m.billImages : a.billImages,
      }))
    );

    // Only a caller who sees amounts needs the pay-by dates
    const promises = new Map<string, Date>();
    if (view === "full" && batches.length) {
      const open = (await PaymentCommitment.find({ entityType: "material", entityId: { $in: batches.map((b) => b._id) }, status: { $ne: "resolved" } })
        .select("entityId commitmentDate")
        .lean()) as any[];
      open.forEach((c) => promises.set(String(c.entityId), c.commitmentDate));
    }

    return successResponse(buildMaterialPurchases({ material, batches, log, view, promises }), "Material purchases retrieved successfully");
  } catch (error: unknown) {
    console.error("GET /api/material/purchases error:", error);
    return errorResponse("Failed to fetch material purchases", 500, error);
  }
};

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
