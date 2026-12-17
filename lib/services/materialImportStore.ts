// Database side of the super-admin Excel material import (see materialImport.ts for the rules).
import { mirrorImport, mirrorImportUndone } from "@/lib/services/money/mirror";
import { mongo, Types } from "mongoose";
import connect from "@/lib/db";
import { Projects } from "@/lib/models/Project";
import { MiniSection } from "@/lib/models/Xsite/mini-section";
import { MaterialActivity } from "@/lib/models/Xsite/materials-activity";
import { MaterialImport } from "@/lib/models/Xsite/MaterialImport";
import { safeRedisDelCache, safeRedisKeysCache } from "@/lib/utils/redis-helpers";
import { logger } from "@/lib/utils/logger";
import { voidLedgerForSource } from "@/lib/services/partnershipService";
import { autoResolveCommitment } from "@/lib/services/paymentCommitmentService";
import type { ImportPlan, MiniSectionInfo, SectionInfo } from "@/lib/services/materialImport";

const IMPORT_USER = {
  userId: "super-admin",
  fullName: "Super Admin (Excel import)",
  userType: "admin",
};

export interface ProjectContext {
  projectId: string;
  projectName: string;
  clientId: string;
  sections: SectionInfo[];
  miniSections: MiniSectionInfo[];
  units: string[];
}

/** Project, its sections and mini-sections, and the units already used — or null if not found. */
export const loadProjectContext = async (projectId: string): Promise<ProjectContext | null> => {
  if (!Types.ObjectId.isValid(projectId)) return null;
  await connect();

  const project = (await Projects.findById(projectId)
    .select("name clientId section MaterialAvailable.unit MaterialUsed.unit")
    .lean()) as any;
  if (!project) return null;

  const sections: SectionInfo[] = (project.section ?? [])
    .map((s: any) => ({
      sectionId: String(s.sectionId || s._id),
      name: String(s.name || "").trim(),
      type: s.type,
    }))
    .filter((s: SectionInfo) => s.name);

  // Two mini-section document shapes exist in the collection; read both, unconverted
  const docs = await MiniSection.collection
    .find(
      { $or: [{ "projectDetails.projectId": projectId }, { projectId }] },
      { projection: { name: 1, sectionId: 1, "mainSectionDetails.sectionId": 1 } }
    )
    .toArray();
  const miniSections: MiniSectionInfo[] = docs
    .map((d: any) => ({
      id: String(d._id),
      name: String(d.name || "").trim(),
      sectionId: String(d.mainSectionDetails?.sectionId || d.sectionId || ""),
    }))
    .filter((m) => m.name && m.sectionId);

  const units = new Set<string>(["bags", "kg", "ton", "pieces", "meter", "sq ft", "cubic ft", "liters", "sheets", "nos"]);
  for (const m of [...(project.MaterialAvailable ?? []), ...(project.MaterialUsed ?? [])]) {
    if (m?.unit) units.add(String(m.unit).trim());
  }

  return {
    projectId: String(project._id),
    projectName: project.name,
    clientId: String(project.clientId),
    sections,
    miniSections,
    units: [...units].sort((a, b) => a.localeCompare(b)),
  };
};

const clearCaches = async (projectId: string, clientId: string) => {
  try {
    for (const pattern of [`material:${projectId}*`, `materialActivity:*`, `projects:${clientId}*`, `project:${projectId}*`]) {
      const keys = await safeRedisKeysCache(pattern);
      if (keys.length) await safeRedisDelCache(...keys);
    }
  } catch (error) {
    logger.warn("Cache clear after material import failed (non-fatal)", { error: String(error) });
  }
};

/** Writes a validated plan to the project. Returns the import record. */
export const applyImport = async (ctx: ProjectContext, plan: ImportPlan, fileName: string, importedBy: string) => {
  const stock = plan.available.map((a) => ({ ...a, _id: new Types.ObjectId() }));
  const record = await MaterialImport.create({
    projectId: ctx.projectId,
    clientId: ctx.clientId,
    projectName: ctx.projectName,
    fileName,
    importedBy,
    purchaseCount: plan.summary.purchaseRows,
    usageCount: plan.summary.usageRows,
    totalCost: plan.summary.totalPurchaseCost,
    status: "applied",
    stock: stock.map((a) => ({ id: String(a._id), qnt: a.qnt })),
  });
  const importId = String(record._id);

  try {
    await Projects.updateOne(
      { _id: new Types.ObjectId(ctx.projectId) },
      {
        $push: {
          MaterialAvailable: { $each: stock.map((a) => ({ ...a, importId })) },
          MaterialUsed: { $each: plan.used.map((u) => ({ _id: new Types.ObjectId(), ...stripNames(u), importId })) },
        },
        $inc: { spent: plan.summary.totalPurchaseCost },
      }
    );
  } catch (error) {
    await MaterialImport.deleteOne({ _id: record._id });
    throw error;
  }

  // Remember each stock entry exactly as it was stored, so undo can tell
  // whether it was used, moved, edited or paid since (Step 3A). If this fails,
  // the record keeps only quantities and undo treats it like an older import.
  try {
    const stored = (await Projects.collection.findOne(
      { _id: new Types.ObjectId(ctx.projectId) },
      { projection: { MaterialAvailable: 1 } }
    )) as { MaterialAvailable?: StoredEntry[] } | null;
    const byId = new Map((stored?.MaterialAvailable ?? []).filter((m) => m.importId === importId).map((m) => [String(m._id), m]));
    const snapshot = stock.map((a) => {
      const m = byId.get(String(a._id));
      if (!m) throw new Error(`Imported stock entry ${String(a._id)} not found after saving`);
      return {
        id: String(m._id),
        qnt: m.qnt,
        name: m.name,
        unit: m.unit,
        specs: m.specs ?? {},
        perUnitCost: m.perUnitCost,
        totalCost: m.totalCost,
        ...(m.contractor_name != null ? { contractor_name: m.contractor_name } : {}),
        ...(m.paymentStatus != null ? { paymentStatus: m.paymentStatus } : {}),
        ...(m.amountPaid != null ? { amountPaid: m.amountPaid } : {}),
      };
    });
    await MaterialImport.updateOne({ _id: record._id }, { $set: { stock: snapshot } });
  } catch (error) {
    logger.error("Material import: stock snapshot failed (undo will check quantities only)", { importId, error: String(error) });
  }

  // The same purchases as bills, and payments where an amount was given (plan step 10)
  await mirrorImport({
    clientId: ctx.clientId,
    projectId: ctx.projectId,
    importId,
    lines: stock.map((a) => ({
      batchId: String(a._id),
      name: a.name,
      unit: a.unit,
      specs: a.specs,
      qty: Number(a.qnt) || 0,
      rate: Number(a.perUnitCost) || 0,
      amount: Number(a.totalCost) || 0,
      vendorName: a.contractor_name || undefined,
      paid: Number(a.amountPaid) || 0,
    })),
  });

  // Activity feed: one "imported" entry, one "used" entry per section / mini-section.
  // Created directly (no push notifications for a bulk import).
  try {
    const date = new Date().toISOString();
    const base = {
      user: IMPORT_USER,
      clientId: ctx.clientId,
      projectId: ctx.projectId,
      projectName: ctx.projectName,
      date,
      importId,
    };
    const activities: any[] = [
      {
        ...base,
        activity: "imported",
        message: `Imported ${plan.purchases.length} material purchase${plan.purchases.length === 1 ? "" : "s"} from Excel${fileName ? ` (${fileName})` : ""}`,
        materials: plan.purchases.map(({ row: _row, remaining: _remaining, ...p }) => ({ ...p, cost: p.totalCost, importId })),
      },
    ];
    const groups = new Map<string, typeof plan.used>();
    for (const u of plan.used) {
      const key = `${u.sectionId ?? ""}|${u.miniSectionId ?? ""}`;
      groups.set(key, [...(groups.get(key) ?? []), u]);
    }
    for (const items of groups.values()) {
      const first = items[0];
      activities.push({
        ...base,
        activity: "used",
        ...(first.sectionId ? { sectionId: first.sectionId, sectionName: first.sectionName } : {}),
        ...(first.miniSectionId ? { miniSectionId: first.miniSectionId, miniSectionName: first.miniSectionName } : {}),
        message: `Usage imported from Excel${fileName ? ` (${fileName})` : ""}`,
        materials: items.map((u) => ({ ...stripNames(u), cost: u.totalCost, importId })),
      });
    }
    await MaterialActivity.insertMany(activities);
  } catch (error) {
    logger.error("Material import: activity entries failed (materials were saved)", { importId, error: String(error) });
  }

  await clearCaches(ctx.projectId, ctx.clientId);
  return record.toObject();
};

export class UndoBlockedError extends Error {}

/** A MaterialAvailable / MaterialUsed entry as read from the collection */
type StoredEntry = {
  _id?: unknown;
  importId?: string;
  name?: string;
  unit?: string;
  specs?: unknown;
  qnt?: number;
  perUnitCost?: number;
  totalCost?: number;
  contractor_name?: string | null;
  paymentStatus?: string | null;
  amountPaid?: number | null;
  billAmount?: number | null;
};

type StockSnapshot = {
  id: string;
  qnt: number;
  name?: string;
  unit?: string;
  specs?: Record<string, unknown>;
  perUnitCost?: number;
  totalCost?: number;
  contractor_name?: string;
  paymentStatus?: string;
  amountPaid?: number;
};

/** Saved before Step 3A: only the quantity is known */
const isLegacySnapshot = (s: StockSnapshot) => s.totalCost === undefined;

const orNull = (v: unknown) => (v === undefined ? null : v);
const isEmptySpecs = (specs: unknown) => !specs || (typeof specs === "object" && Object.keys(specs as object).length === 0);

/** A condition that matches the stock entry only while it is exactly as the import stored it */
const unchangedSinceImport = (s: StockSnapshot, importId: string): Record<string, unknown> => {
  const base = { _id: new Types.ObjectId(s.id), importId, qnt: s.qnt, billAmount: null };
  // An older import can't tell a later payment from one in the file, so a batch
  // with payment info blocks the undo
  if (isLegacySnapshot(s)) return { ...base, paymentStatus: null };
  return {
    ...base,
    name: s.name,
    unit: s.unit,
    specs: isEmptySpecs(s.specs) ? { $in: [{}, null] } : s.specs,
    perUnitCost: s.perUnitCost,
    totalCost: s.totalCost,
    contractor_name: orNull(s.contractor_name),
    paymentStatus: orNull(s.paymentStatus),
    amountPaid: orNull(s.amountPaid),
  };
};

const sameValue = (a: unknown, b: unknown) => (a ?? null) === (b ?? null);

/** Why this stock entry blocks the undo, or null if it is unchanged */
const whatChanged = (s: StockSnapshot, m: StoredEntry | undefined): string | null => {
  if (!m) return "was used up or deleted in the app";
  if (m.billAmount !== undefined && m.billAmount !== null) return "was moved to another site";
  if (isLegacySnapshot(s)) {
    if (m.paymentStatus != null) {
      return "carries a payment, and this import was saved before payments were tracked, so a later payment can't be ruled out";
    }
    return Number(m.qnt) !== s.qnt ? "was used or changed" : null;
  }
  if (!sameValue(m.amountPaid, s.amountPaid) || !sameValue(m.paymentStatus, s.paymentStatus)) return "was paid";
  const otherFieldsSame =
    m.name === s.name &&
    m.unit === s.unit &&
    m.perUnitCost === s.perUnitCost &&
    m.totalCost === s.totalCost &&
    sameValue(m.contractor_name, s.contractor_name) &&
    JSON.stringify(isEmptySpecs(m.specs) ? {} : m.specs) === JSON.stringify(isEmptySpecs(s.specs) ? {} : s.specs);
  if (otherFieldsSame && Number(m.qnt) < s.qnt) return "was used";
  if (otherFieldsSame && Number(m.qnt) === s.qnt) return null;
  return "was edited";
};

/**
 * Removes everything an import added. Returns null if the import isn't found or already undone.
 * Throws UndoBlockedError, naming the material, when imported stock was used, moved,
 * edited or paid in the app since: removing it would lose those records.
 *
 * The check and the delete are one update on the project, with every imported
 * stock entry's stored values as its condition, so a change saved at the same
 * moment either blocks the undo or isn't there yet (rule G).
 */
export const undoImport = async (importId: string) => {
  if (!Types.ObjectId.isValid(importId)) return null;
  await connect();
  const record = (await MaterialImport.findOne({ _id: importId, status: "applied" }).lean()) as any;
  if (!record) return null;

  const stock = (record.stock ?? []) as StockSnapshot[];
  const projectId = new Types.ObjectId(record.projectId);
  const removed = await Projects.collection.updateOne(
    {
      _id: projectId,
      // Something of this import is still there, so it can't be undone twice
      $or: [{ "MaterialAvailable.importId": importId }, { "MaterialUsed.importId": importId }],
      ...(stock.length ? { $and: stock.map((s) => ({ MaterialAvailable: { $elemMatch: unchangedSinceImport(s, importId) } })) } : {}),
    },
    {
      $pull: { MaterialAvailable: { importId }, MaterialUsed: { importId } },
      $inc: { spent: -Number(record.totalCost || 0) },
    } as unknown as mongo.UpdateFilter<mongo.Document>
  );

  if (removed.matchedCount === 0) {
    const project = (await Projects.collection.findOne(
      { _id: projectId },
      { projection: { MaterialAvailable: 1, MaterialUsed: 1 } }
    )) as { MaterialAvailable?: StoredEntry[]; MaterialUsed?: StoredEntry[] } | null;
    const available = project?.MaterialAvailable ?? [];
    const leftOver = [...available, ...(project?.MaterialUsed ?? [])].some((m) => m.importId === importId);
    if (!leftOver) {
      // Already undone (at the same moment, or a run that stopped before marking it)
      await MaterialImport.updateOne({ _id: record._id, status: "applied" }, { status: "undone", undoneAt: new Date() });
      return null;
    }
    const reasons = stock
      .map((s) => {
        const m = available.find((b) => String(b._id) === s.id);
        const why = whatChanged(s, m);
        const name = s.name ?? m?.name ?? "A material";
        const unit = s.unit ?? m?.unit;
        return why ? `${name}${unit ? ` (${unit})` : ""} ${why}` : null;
      })
      .filter(Boolean) as string[];
    if (reasons.length === 0) {
      throw new UndoBlockedError("The imported stock changed while undoing. Please try again.");
    }
    const shown = reasons.slice(0, 3).join("; ");
    const more = reasons.length > 3 ? `; and ${reasons.length - 3} more` : "";
    throw new UndoBlockedError(`This import can't be undone automatically: ${shown}${more} after the import.`);
  }

  await MaterialActivity.deleteMany({ importId });
  await MaterialImport.updateOne({ _id: record._id }, { status: "undone", undoneAt: new Date() });

  // Its bills and payments go too: the payment made with the import is reversed, then the bills cancelled (plan step 10)
  await mirrorImportUndone(record.clientId, importId);

  // The import's own money records go with it. A payment made later would have
  // blocked the undo above, so these can only be the import's own.
  const batchIds = stock.map((s) => s.id);
  await voidLedgerForSource("material", batchIds, "Excel import undone");
  for (const id of batchIds) {
    try {
      await autoResolveCommitment("material", id, "manually_cleared");
    } catch (error) {
      logger.error("Material import undo: closing a promise failed", { importId, batchId: id, error: String(error) });
    }
  }

  await clearCaches(record.projectId, record.clientId);
  return { ...record, status: "undone" };
};

export const listImports = async (projectId: string) => {
  await connect();
  return MaterialImport.find({ projectId }).sort({ createdAt: -1 }).limit(50).lean();
};

// MaterialUsed / activity materials don't store section names
const stripNames = ({ sectionName: _s, miniSectionName: _m, ...rest }: ImportPlan["used"][number]) => rest;
