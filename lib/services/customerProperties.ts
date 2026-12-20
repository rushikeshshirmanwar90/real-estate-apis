// lib/services/customerProperties.ts
// What a customer (flat/house buyer) owns, and how far along it is. Used only by the
// read-only /api/customer/me/* routes (customerlogin.md §3.5).
//
// Ownership is read from the Building documents (the side the builder edits), not from
// Customer.myFlats/myHouses, so a stale entry on the customer can never grant access.
//   flat  → Building.floors[].units[].customerInfo.customerId === customerId (stored as a string)
//   house → Building.ownerInfo.customerId === customerId (row-house house, Building.rowHouseId set)
import { Types } from "mongoose";
import { Building } from "@/lib/models/Building";
import { Projects } from "@/lib/models/Project";
import { RowHouse } from "@/lib/models/RowHouse";
import { MiniSection } from "@/lib/models/Xsite/mini-section";
import { ConstructionTracker } from "@/lib/models/Xsite/construction-tracker";
import { slabProgress, wholePct } from "@/lib/utils/constructionTracker";

export interface BuildingProgress {
  /** 0–100, average over the building's work stages; null when nothing is tracked yet */
  overallProgress: number | null;
  stagesTotal: number;
  stagesCompleted: number;
  /** Most recent tracker change, if any */
  lastUpdatedAt: string | null;
}

export interface OwnedProperty {
  /** unitId for a flat, buildingId for a house: stable id for the app's detail route */
  id: string;
  kind: "flat" | "house";
  project: { id: string; name: string; address: string | null; city: string | null; state: string | null };
  /** The building whose progress the customer follows (their tower, or their house) */
  section: { id: string; name: string; images: string[] };
  /** Row house this house belongs to */
  rowHouse: { id: string; name: string } | null;
  floor: { id: string; number: number; name: string | null } | null;
  unit: { id: string; number: string; type: string | null; area: number | null } | null;
  houseName: string | null;
  assignedAt: string | null;
  buildingProgress: BuildingProgress;
}

const ownerFilter = (customerId: string) => {
  const or: Record<string, unknown>[] = [{ "floors.units.customerInfo.customerId": customerId }];
  if (Types.ObjectId.isValid(customerId)) {
    or.push({ "ownerInfo.customerId": new Types.ObjectId(customerId) });
  }
  return { $or: or };
};

const isMine = (value: unknown, customerId: string) => value != null && String(value) === customerId;

const roundPct = (n: number) => Math.max(0, Math.min(100, Math.round(n)));

/**
 * Progress per building, from its mini-sections (Foundation, 1st slab…) and their trackers.
 * A stage without a tracker counts as 100 when marked completed, else 0.
 */
export const getBuildingProgress = async (buildingIds: string[]): Promise<Map<string, BuildingProgress>> => {
  const result = new Map<string, BuildingProgress>();
  for (const id of buildingIds) {
    result.set(id, { overallProgress: null, stagesTotal: 0, stagesCompleted: 0, lastUpdatedAt: null });
  }
  if (buildingIds.length === 0) return result;

  const miniSections = (await MiniSection.find({ "mainSectionDetails.sectionId": { $in: buildingIds } })
    .select("_id name mainSectionDetails.sectionId isCompleted")
    .lean()) as any[];
  if (miniSections.length === 0) return result;

  const trackers = (await ConstructionTracker.find({
    miniSectionId: { $in: miniSections.map((m) => String(m._id)) },
  })
    .select("miniSectionId phases.name phases.progress updatedAt")
    .lean()) as any[];
  const trackerByMini = new Map(trackers.map((t) => [String(t.miniSectionId), t]));

  const sums = new Map<string, { sum: number; count: number; done: number; last: number }>();
  for (const ms of miniSections) {
    const buildingId = String(ms.mainSectionDetails?.sectionId);
    const tracker = trackerByMini.get(String(ms._id));
    const pct = ms.isCompleted ? 100 : slabProgress(ms.name, tracker?.phases);
    const agg = sums.get(buildingId) || { sum: 0, count: 0, done: 0, last: 0 };
    agg.sum += pct;
    agg.count += 1;
    if (ms.isCompleted || pct >= 100) agg.done += 1;
    if (tracker?.updatedAt) agg.last = Math.max(agg.last, new Date(tracker.updatedAt).getTime());
    sums.set(buildingId, agg);
  }

  for (const [buildingId, agg] of sums) {
    result.set(buildingId, {
      overallProgress: agg.count ? wholePct(agg.sum, agg.count) : null,
      stagesTotal: agg.count,
      stagesCompleted: agg.done,
      lastUpdatedAt: agg.last ? new Date(agg.last).toISOString() : null,
    });
  }
  return result;
};

/** Average over the project's slabs, by the same rule as a building; null when it has none */
export const getProjectProgress = async (projectId: string): Promise<number | null> => {
  const slabs = (await MiniSection.find({ $or: [{ "projectDetails.projectId": projectId }, { projectId }] })
    .select("_id name isCompleted")
    .lean()) as any[];
  if (slabs.length === 0) return null;

  const trackers = (await ConstructionTracker.find({ miniSectionId: { $in: slabs.map((s) => String(s._id)) } })
    .select("miniSectionId phases.name phases.progress")
    .lean()) as any[];
  const trackerBySlab = new Map(trackers.map((t) => [String(t.miniSectionId), t]));
  const sum = slabs.reduce(
    (total, s) => total + (s.isCompleted ? 100 : slabProgress(s.name, trackerBySlab.get(String(s._id))?.phases)),
    0
  );
  return wholePct(sum, slabs.length);
};

const EMPTY_PROGRESS: BuildingProgress = { overallProgress: null, stagesTotal: 0, stagesCompleted: 0, lastUpdatedAt: null };

/**
 * Every flat and house the customer owns, newest link first.
 * Pass { withProgress: false } when only ownership/labels are needed (skips the tracker queries).
 */
export const getOwnedProperties = async (
  customerId: string,
  { withProgress = true }: { withProgress?: boolean } = {},
): Promise<OwnedProperty[]> => {
  const buildings = (await Building.find(ownerFilter(customerId))
    .select("name images projectId rowHouseId ownerInfo floors._id floors.floorNumber floors.floorName floors.units")
    .lean()) as any[];
  if (buildings.length === 0) return [];

  const projectIds = [...new Set(buildings.map((b) => String(b.projectId)).filter(Boolean))];
  const rowHouseIds = [...new Set(buildings.map((b) => (b.rowHouseId ? String(b.rowHouseId) : "")).filter(Boolean))];

  const [projects, rowHouses, progress] = await Promise.all([
    Projects.find({ _id: { $in: projectIds } }).select("name address city state").lean() as Promise<any[]>,
    rowHouseIds.length
      ? (RowHouse.find({ _id: { $in: rowHouseIds } }).select("name").lean() as Promise<any[]>)
      : Promise.resolve([] as any[]),
    getBuildingProgress(withProgress ? buildings.map((b) => String(b._id)) : []),
  ]);
  const projectById = new Map(projects.map((p) => [String(p._id), p]));
  const rowHouseById = new Map(rowHouses.map((r) => [String(r._id), r]));

  const owned: OwnedProperty[] = [];
  for (const b of buildings) {
    const buildingId = String(b._id);
    const p = projectById.get(String(b.projectId));
    const base = {
      project: {
        id: String(b.projectId),
        name: p?.name || "Your project",
        address: p?.address || null,
        city: p?.city || null,
        state: p?.state || null,
      },
      section: { id: buildingId, name: b.name, images: Array.isArray(b.images) ? b.images : [] },
      buildingProgress: progress.get(buildingId) ?? EMPTY_PROGRESS,
    };

    if (b.rowHouseId && isMine(b.ownerInfo?.customerId, customerId)) {
      const rh = rowHouseById.get(String(b.rowHouseId));
      owned.push({
        ...base,
        id: buildingId,
        kind: "house",
        rowHouse: { id: String(b.rowHouseId), name: rh?.name || "Row house" },
        floor: null,
        unit: null,
        // Houses are stored as "Building N" but builders call them "House N"
        houseName: (b.name || "").replace(/buildings?/i, "House").trim() || b.name,
        assignedAt: b.ownerInfo?.assignedAt ? new Date(b.ownerInfo.assignedAt).toISOString() : null,
      });
    }

    for (const f of b.floors || []) {
      for (const u of f.units || []) {
        if (!isMine(u.customerInfo?.customerId, customerId)) continue;
        owned.push({
          ...base,
          id: String(u._id),
          kind: "flat",
          rowHouse: null,
          floor: { id: String(f._id), number: f.floorNumber, name: f.floorName || null },
          unit: {
            id: String(u._id),
            number: u.unitNumber,
            type: u.type || null,
            area: typeof u.area === "number" ? u.area : null,
          },
          houseName: null,
          assignedAt: u.bookingDate ? new Date(u.bookingDate).toISOString() : null,
        });
      }
    }
  }

  return owned.sort((a, b) => (b.assignedAt || "").localeCompare(a.assignedAt || ""));
};

/** Project ids the customer owns something in (for access checks). */
export const getOwnedProjectIds = async (customerId: string): Promise<Set<string>> => {
  const buildings = (await Building.find(ownerFilter(customerId)).select("projectId").lean()) as any[];
  return new Set(buildings.map((b) => String(b.projectId)));
};

/** Building (section) ids the customer owns something in (for access checks). */
export const getOwnedSectionIds = async (customerId: string): Promise<Set<string>> => {
  const buildings = (await Building.find(ownerFilter(customerId)).select("_id").lean()) as any[];
  return new Set(buildings.map((b) => String(b._id)));
};

// ---- Stage-by-stage progress for one building (GET /api/customer/me/progress) ----

export type PhaseStatus = "NOT_STARTED" | "IN_PROGRESS" | "ON_HOLD" | "COMPLETED";

export interface CustomerPhase {
  name: string;
  order: number;
  status: PhaseStatus;
  progress: number;
  subPhases: { name: string; status: PhaseStatus; progress: number }[];
}

export interface CustomerStage {
  id: string;
  /** Mini-section name, e.g. "Foundation", "1st slab" */
  name: string;
  isCompleted: boolean;
  progress: number;
  /** Name of the phase the site team marked as current, if any */
  currentPhase: string | null;
  lastUpdatedAt: string | null;
  phases: CustomerPhase[];
}

export interface SectionProgress extends BuildingProgress {
  sectionId: string;
  stages: CustomerStage[];
}

const STATUSES: PhaseStatus[] = ["NOT_STARTED", "IN_PROGRESS", "ON_HOLD", "COMPLETED"];
const asStatus = (s: unknown): PhaseStatus => (STATUSES.includes(s as PhaseStatus) ? (s as PhaseStatus) : "NOT_STARTED");

/**
 * Work stages of one building, oldest first (the order the builder added them), with each
 * stage's phases. Only names, status and % leave the server: daily-update remarks, delay
 * reasons, site issues, next actions, documents and raw tracker photos are internal (plan D3).
 */
export const getSectionProgress = async (sectionId: string): Promise<SectionProgress> => {
  const [summaryMap, miniSections] = await Promise.all([
    getBuildingProgress([sectionId]),
    MiniSection.find({ "mainSectionDetails.sectionId": sectionId })
      .select("_id name isCompleted completedAt activePhaseId createdAt")
      .sort({ createdAt: 1 })
      .lean() as Promise<any[]>,
  ]);

  const trackers = miniSections.length
    ? ((await ConstructionTracker.find({ miniSectionId: { $in: miniSections.map((m) => String(m._id)) } })
        .select("miniSectionId updatedAt phases._id phases.name phases.order phases.status phases.progress phases.subPhases.name phases.subPhases.status phases.subPhases.progress")
        .lean()) as any[])
    : [];
  const trackerByMini = new Map(trackers.map((t) => [String(t.miniSectionId), t]));

  const stages: CustomerStage[] = miniSections.map((ms) => {
    const tracker = trackerByMini.get(String(ms._id));
    const rawPhases: any[] = Array.isArray(tracker?.phases) ? tracker.phases : [];
    const phases: CustomerPhase[] = rawPhases
      .map((p) => ({
        name: p.name,
        order: Number(p.order) || 0,
        status: asStatus(p.status),
        progress: roundPct(Number(p.progress) || 0),
        subPhases: (p.subPhases || []).map((sp: any) => ({
          name: sp.name,
          status: asStatus(sp.status),
          progress: roundPct(Number(sp.progress) || 0),
        })),
      }))
      .sort((a, b) => a.order - b.order);
    const current = ms.activePhaseId ? rawPhases.find((p) => String(p._id) === String(ms.activePhaseId)) : null;
    const updated = tracker?.updatedAt || ms.completedAt || null;

    return {
      id: String(ms._id),
      name: ms.name,
      isCompleted: !!ms.isCompleted,
      // Same rule as getBuildingProgress, so the stage list adds up to the ring
      progress: ms.isCompleted ? 100 : slabProgress(ms.name, rawPhases),
      currentPhase: !ms.isCompleted && current?.name ? current.name : null,
      lastUpdatedAt: updated ? new Date(updated).toISOString() : null,
      phases,
    };
  });

  return { sectionId, ...summaryMap.get(sectionId)!, stages };
};
