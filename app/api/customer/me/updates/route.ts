import { NextRequest } from "next/server";
import { Types } from "mongoose";
import connect from "@/lib/db";
import { authStatus } from "@/lib/auth";
import { requireCustomer } from "@/lib/auth/customer";
import { CustomerUpdate } from "@/lib/models/Xsite/CustomerUpdate";
import { getOwnedProperties, type OwnedProperty } from "@/lib/services/customerProperties";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { isValidObjectId } from "@/lib/utils/validation";
import { logger } from "@/lib/utils/logger";

// GET /api/customer/me/updates?sectionId=&scope=building|mine&unitId=&page=  (customerlogin.md §3.5)
// Updates the site team sent to the signed-in customer, newest first, 20 per page.
//   no sectionId   → the feed across every home they own (Updates tab)
//   scope=mine     → only updates sent to one flat (audience 'unit'), "Updates for your flat"
//   scope=building → only updates for the whole building/house (audience 'section')
//   unitId         → with scope=mine, one specific flat (a buyer may own two in a building)
// Only homes the customer owns today are included: once a flat is unlinked, its updates go too.
// Staff names are not shown to customers, only their role.
const PAGE_SIZE = 20;

const ROLE_LABEL: Record<string, string> = {
  admin: "Builder",
  "site-engineer": "Site Engineer",
  supervisor: "Supervisor",
  manager: "Manager",
};
const roleLabel = (role?: string) =>
  ROLE_LABEL[role || "admin"] ||
  (role || "Site team").split(/[-_\s]+/).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");

const propertyLabel = (p: OwnedProperty) => (p.kind === "flat" ? `Flat ${p.unit?.number ?? ""}`.trim() : p.houseName || p.section.name);

export const GET = async (req: NextRequest) => {
  let customerId: string;
  try {
    customerId = (await requireCustomer(req)).customerId;
  } catch (error) {
    return errorResponse(error instanceof Error ? error.message : "Unauthorized", authStatus(error));
  }

  try {
    const params = new URL(req.url).searchParams;
    const sectionId = params.get("sectionId");
    const scope = params.get("scope");
    const unitId = params.get("unitId");
    const page = Math.max(1, parseInt(params.get("page") || "1", 10) || 1);

    if (sectionId && !isValidObjectId(sectionId)) return errorResponse("Invalid sectionId", 400);
    if (unitId && !isValidObjectId(unitId)) return errorResponse("Invalid unitId", 400);
    if (scope && scope !== "mine" && scope !== "building") return errorResponse("scope must be 'mine' or 'building'", 400);

    await connect();
    const owned = await getOwnedProperties(customerId, { withProgress: false });
    const ownedSections = [...new Set(owned.map((p) => p.section.id))];

    if (sectionId && !ownedSections.includes(sectionId)) {
      return errorResponse("You can only view updates for a building you own a home in.", 403);
    }
    if (unitId && !owned.some((p) => p.unit?.id === unitId)) {
      return errorResponse("This flat isn't linked to your account.", 403);
    }
    if (ownedSections.length === 0) {
      return successResponse({ items: [], page, hasMore: false, total: 0 }, "0 update(s)");
    }

    const filter: Record<string, unknown> = {
      recipientCustomerIds: new Types.ObjectId(customerId),
      sectionId: { $in: (sectionId ? [sectionId] : ownedSections).map((id) => new Types.ObjectId(id)) },
    };
    if (scope === "mine") filter.audience = "unit";
    if (scope === "building") filter.audience = "section";
    if (unitId) filter.unitId = new Types.ObjectId(unitId);

    const [docs, total] = await Promise.all([
      CustomerUpdate.find(filter)
        .select("sectionId sectionName sectionKind projectId projectName audience unitId unitNumber title message images phaseName postedBy.role createdAt")
        .sort({ createdAt: -1 })
        .skip((page - 1) * PAGE_SIZE)
        .limit(PAGE_SIZE)
        .lean() as Promise<any[]>,
      CustomerUpdate.countDocuments(filter),
    ]);

    // Which of the customer's homes each update belongs to (for the label and the link)
    const byUnit = new Map(owned.filter((p) => p.unit).map((p) => [p.unit!.id, p]));
    const bySection = new Map<string, OwnedProperty>();
    for (const p of owned) if (!bySection.has(p.section.id)) bySection.set(p.section.id, p);

    const items = docs.map((u) => {
      const home = (u.unitId && byUnit.get(String(u.unitId))) || bySection.get(String(u.sectionId)) || null;
      return {
        _id: String(u._id),
        audience: u.audience as "section" | "unit",
        sectionId: String(u.sectionId),
        sectionName: u.sectionName,
        sectionKind: u.sectionKind,
        projectName: u.projectName,
        unitNumber: u.unitNumber || null,
        property: home ? { id: home.id, label: propertyLabel(home) } : null,
        title: u.title,
        message: u.message || "",
        images: (u.images || []).map((i: any) => ({ url: i.url, width: i.width ?? null, height: i.height ?? null })),
        phaseName: u.phaseName || null,
        postedByRole: roleLabel(u.postedBy?.role),
        createdAt: u.createdAt ? new Date(u.createdAt).toISOString() : null,
      };
    });

    return successResponse({ items, page, hasMore: page * PAGE_SIZE < total, total }, `${total} update(s)`);
  } catch (error: unknown) {
    logger.error("GET /api/customer/me/updates error", {
      error: error instanceof Error ? error.message : String(error),
    });
    return errorResponse("Failed to load updates", 500, error);
  }
};
