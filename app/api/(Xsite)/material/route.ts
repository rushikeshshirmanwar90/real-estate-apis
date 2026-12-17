import { mirrorPurchase, billPaymentBlock, mirrorBatchDeleted, mirrorBatchEdited } from "@/lib/services/money/mirror";
import { withRequestId } from "@/lib/services/money/requestLog";
import { clientAccessError, projectAccessError, scopeAccessError } from "@/lib/auth/session";
import { orderLabel, orderOfBatch, ordersOfBatches, receivingOrderId } from "@/lib/services/orderBatches";
import connect from "@/lib/db";
import { Projects } from "@/lib/models/Project";
import { MaterialActivity } from "@/lib/models/Xsite/materials-activity";
import { NextRequest, NextResponse } from "next/server";
import { Types } from "mongoose";
import { checkValidClient, authStatus, type Session } from "@/lib/auth";
import { 
  safeRedisGetCache, 
  safeRedisSetCache, 
  invalidateCachePattern,
  safeRedisKeysCache,
  safeRedisDelCache
} from "@/lib/utils/redis-helpers";
import { errorResponse } from "@/lib/utils/api-response";
import { notifyMaterialActivityCreated } from "@/lib/services/notificationService";
import {
  upsertCommitment,
  autoResolveCommitment,
  resolveCommitments,
  refreshCommitmentAmountIfActive,
  findActiveCommitments,
} from "@/lib/services/paymentCommitmentService";
import {
  combineLedgerResults,
  LedgerResult,
  recordAttributedPayments,
  resolveActor,
  resolvePaymentAttribution,
  voidLedgerForSource,
} from "@/lib/services/partnershipService";
import {
  BATCH_STATE_FIELDS,
  billOf,
  ConflictError,
  dueOf,
  hasMovedStock,
  isUsedUp,
  MONEY_SLACK,
  movedMessage,
  paymentStatusFor,
  paymentEntryError,
  partialPurchaseError,
  retryOnConflict,
  type StoredBatch,
  type StoredProject,
  unchangedSince,
  vendorKey,
  wasUsedOrMoved,
  withoutUsedUp,
} from "@/lib/services/materialStock";

type Specs = Record<string, unknown>;

// Vendor bill photo uploaded via POST /api/material/bill-upload. Only the hosted
// URL travels with the material — never the image binary.
type BillImage = {
  url: string;
  publicId?: string;
  uploadedAt?: Date;
};

type AddMaterialStockItem = {
  projectId: string;
  materialName: string;
  unit: string;
  specs?: Specs;
  qnt: number | string;
  perUnitCost: number | string;
  mergeIfExists?: boolean;
  contractor_name?: string;
  paymentStatus?: 'full' | 'partial' | 'unpaid';
  amountPaid?: number;
  billingDate?: string;
  billImages?: Array<{ url?: string; publicId?: string; uploadedAt?: string }> | null;
  materialImages?: Array<{
    url?: string;
    publicId?: string;
    uploadedAt?: string;
    location?: {
      latitude?: number;
      longitude?: number;
      address?: string;
      timestamp?: string;
    };
  }> | null;
  // Required when paymentStatus is 'partial'/'unpaid' — when the vendor will
  // be paid. Drives the payment-commitment reminder/overdue notifications.
  commitmentDate?: string;
  // Who paid amountPaid, when the project has a partnership (see partnershipService)
  paidBy?: unknown;
};

type MaterialSubdoc = {
  _id?: Types.ObjectId | string;
  name: string;
  unit: string;
  specs?: Specs;
  qnt: number;
  perUnitCost: number;
  totalCost: number;
  contractor_name?: string;
  paymentStatus?: 'full' | 'partial' | 'unpaid';
  amountPaid?: number;
  billingDate?: Date;
  billImages?: BillImage[];
  materialImages?: any[];
};

// Keeps only entries that carry a usable http(s) URL and drops duplicates, so a
// malformed client payload can never write junk bill records.
const sanitizeBillImages = (raw: AddMaterialStockItem["billImages"]): BillImage[] => {
  if (!Array.isArray(raw)) return [];

  const seen = new Set<string>();
  const cleaned: BillImage[] = [];

  for (const entry of raw) {
    const url = typeof entry?.url === "string" ? entry.url.trim() : "";
    if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.add(url);

    const uploadedAt = entry?.uploadedAt ? new Date(entry.uploadedAt) : undefined;
    cleaned.push({
      url,
      ...(entry?.publicId ? { publicId: String(entry.publicId) } : {}),
      uploadedAt:
        uploadedAt && !Number.isNaN(uploadedAt.getTime()) ? uploadedAt : new Date(),
    });
  }

  return cleaned;
};

// Sanitizes material/site photos with embedded location
const sanitizeMaterialImages = (raw: AddMaterialStockItem["materialImages"]): any[] => {
  if (!Array.isArray(raw)) return [];

  const seen = new Set<string>();
  const cleaned: any[] = [];

  for (const entry of raw) {
    const url = typeof entry?.url === "string" ? entry.url.trim() : "";
    if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.add(url);

    const uploadedAt = entry?.uploadedAt ? new Date(entry.uploadedAt) : undefined;
    cleaned.push({
      url,
      ...(entry?.publicId ? { publicId: String(entry.publicId) } : {}),
      uploadedAt:
        uploadedAt && !Number.isNaN(uploadedAt.getTime()) ? uploadedAt : new Date(),
      ...(entry?.location && typeof entry.location === 'object'
        ? {
            location: {
              latitude: typeof entry.location.latitude === 'number' ? entry.location.latitude : undefined,
              longitude: typeof entry.location.longitude === 'number' ? entry.location.longitude : undefined,
              address: typeof entry.location.address === 'string' ? entry.location.address : undefined,
              timestamp: typeof entry.location.timestamp === 'string' ? entry.location.timestamp : undefined,
            },
          }
        : {}),
    });
  }

  return cleaned;
};

// "Cement (bags)", for messages about one purchase item
const describeItem = (item: Partial<AddMaterialStockItem> | undefined): string => {
  const name = typeof item?.materialName === "string" && item.materialName.trim() ? item.materialName.trim() : "A material";
  return typeof item?.unit === "string" && item.unit.trim() ? `${name} (${item.unit.trim()})` : name;
};

// Union of two photo lists, first-seen URL wins (used when batches merge).
const mergeMaterialImages = (existing: any[] = [], incoming: any[] = []): any[] => {
  const byUrl = new Map<string, any>();
  for (const img of [...existing, ...incoming]) {
    if (img?.url && !byUrl.has(img.url)) byUrl.set(img.url, img);
  }
  return Array.from(byUrl.values());
};

// Union of two bill lists, first-seen URL wins (used when batches merge).
const mergeBillImages = (existing: BillImage[] = [], incoming: BillImage[] = []): BillImage[] => {
  const byUrl = new Map<string, BillImage>();
  for (const bill of [...existing, ...incoming]) {
    if (bill?.url && !byUrl.has(bill.url)) byUrl.set(bill.url, bill);
  }
  return Array.from(byUrl.values());
};

// Merges live PaymentCommitment status onto each material batch. Kept out of
// the Redis-cached payload (which lives for 24h) so an overdue transition
// from the daily cron, or a payment recorded elsewhere, always shows up
// immediately instead of waiting for the material cache to expire.
const attachCommitments = async (materials: any[]): Promise<any[]> => {
  if (!Array.isArray(materials) || materials.length === 0) return materials;
  const ids = materials.map((m) => m?._id).filter(Boolean);
  const commitmentsById = await findActiveCommitments("material", ids);
  return materials.map((m) => ({
    ...m,
    commitment: commitmentsById.get(String(m?._id)) || null,
  }));
};

// Which batches a list shows (rule E): those with stock left, and, only when the
// new app asks with includeUsedUp=1, used-up batches that still have money due.
// Same rule as isShownInList() in lib/services/materialStock.ts.
const shownBatchesMatch = (includeUsedUp: boolean) => {
  const inStock = { "MaterialAvailable.qnt": { $gt: 0 } };
  if (!includeUsedUp) return { $match: inStock };
  const m = "$MaterialAvailable";
  const bill = { $ifNull: [`${m}.billAmount`, { $ifNull: [`${m}.totalCost`, 0] }] };
  const moneyDue = {
    $expr: {
      $and: [
        { $ne: [{ $ifNull: [`${m}.paymentStatus`, null] }, null] },
        { $gt: [{ $subtract: [bill, { $ifNull: [`${m}.amountPaid`, 0] }] }, MONEY_SLACK] },
      ],
    },
  };
  return { $match: { $or: [inStock, moneyDue] } };
};

// ─── GET: Fetch MaterialAvailable ────────────────────────────
export const GET = async (req: NextRequest) => {
  // Bearer token authentication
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
    const projectId    = searchParams.get("projectId");
    const clientId     = searchParams.get("clientId");
    const sortBy       = searchParams.get("sortBy")             || "createdAt";
    const sortOrder    = searchParams.get("sortOrder")          || "desc";
    const sectionId    = searchParams.get("sectionId");         // ✅ NEW: Section filtering
    const page         = parseInt(searchParams.get("page") || "1");
    const limit        = Math.min(parseInt(searchParams.get("limit") || "10"), 5000); // ✅ Pagination: default 10, max 5000
    const cacheBuster  = searchParams.get("_t");                // ✅ Cache busting parameter (ignored, just for client-side cache bypass)
    // Batches used up (quantity 0) are kept while money is due on them. Old app
    // versions must not see them; the new app asks for them with includeUsedUp=1.
    const includeUsedUp = searchParams.get("includeUsedUp") === "1";

    if (!projectId || !clientId) {
      return NextResponse.json(
        { message: "Project ID and Client ID are required" },
        { status: 400 }
      );
    }
    const denied = await scopeAccessError(session, { clientId, projectId });
    if (denied) return denied;

    // Validate ObjectId format
    if (!Types.ObjectId.isValid(projectId) || !Types.ObjectId.isValid(clientId)) {
      return NextResponse.json(
        { message: "Invalid project ID or client ID format" },
        { status: 400 }
      );
    }

    // Validate pagination parameters
    if (page < 1 || limit < 1) {
      return NextResponse.json(
        { message: "Page and limit must be positive integers" },
        { status: 400 }
      );
    }

    // Bearer token authentication complete
    await connect();

    // Check cache first (exclude cache buster from cache key)
    const cacheKey = `material:${projectId}:${clientId}:${sectionId || 'all'}:${sortBy}:${sortOrder}:${page}:${limit}${includeUsedUp ? ':usedUp' : ''}`;
    console.log(`🔍 Cache key: ${cacheKey}${cacheBuster ? ` (cache buster: ${cacheBuster})` : ''}`);

    // `_t` (cache buster) = caller wants fresh data, so bypass the cached copy.
    const cachedData = cacheBuster ? null : await safeRedisGetCache(cacheKey);
    if (cachedData) {
      const cacheValue = JSON.parse(cachedData);
      if (Array.isArray(cacheValue.MaterialAvailable)) {
        cacheValue.MaterialAvailable = await attachCommitments(cacheValue.MaterialAvailable);
      }
      return NextResponse.json(cacheValue, { status: 200 });
    }

    // ✅ NEW: Enhanced pipeline with pagination and section filtering
    const pipeline: any[] = [
      {
        $match: {
          _id:      new Types.ObjectId(projectId),
          clientId: new Types.ObjectId(clientId),
        },
      },
      {
        $unwind: {
          path: "$MaterialAvailable",
          preserveNullAndEmptyArrays: false,
        },
      },
      shownBatchesMatch(includeUsedUp),
    ];

    // ✅ NEW: Add section filtering if provided
    if (sectionId && sectionId !== 'all-sections') {
      let sectionIdMatchCondition: any;
      
      if (sectionId.includes(',')) {
        sectionIdMatchCondition = { "MaterialAvailable.sectionId": { $in: sectionId.split(',') } };
      } else {
        sectionIdMatchCondition = { "MaterialAvailable.sectionId": sectionId };
      }
      
      pipeline.push({
        $match: {
          $or: [
            sectionIdMatchCondition,
            { "MaterialAvailable.sectionId": { $exists: false } }, // Include global materials
            { "MaterialAvailable.sectionId": null }
          ]
        }
      } as any);
    }

    // Add sorting field
    pipeline.push({
      $addFields: {
        "MaterialAvailable.sortField": {
          $cond: {
            if:   { $eq: [sortBy, "createdAt"] },
            then: { $ifNull: ["$MaterialAvailable.createdAt", new Date()] },
            else: {
              $cond: {
                if:   { $eq: [sortBy, "name"] },
                then: "$MaterialAvailable.name",
                else: {
                  $cond: {
                    if:   { $eq: [sortBy, "totalCost"] },
                    then: "$MaterialAvailable.totalCost",
                    else: "$MaterialAvailable.qnt",
                  },
                },
              },
            },
          },
        },
      },
    });

    // Sort materials. _id breaks ties (same date, or no date at all), so every page
    // keeps one order and the app can join the pages without skipping or repeating a batch.
    const direction = sortOrder === "asc" ? 1 : -1;
    pipeline.push({ $sort: { "MaterialAvailable.sortField": direction, "MaterialAvailable._id": direction } });

    // ✅ NEW: Add pagination
    const skip = (page - 1) * limit;
    if (skip > 0) {
      pipeline.push({ $skip: skip });
    }
    pipeline.push({ $limit: limit });

    // Group results
    pipeline.push({
      $group: {
        _id:        "$_id",
        materials:  { $push: "$MaterialAvailable" },
      },
    });

    // ✅ NEW: Get total count for pagination (separate query for accurate count)
    const countPipeline = [
      {
        $match: {
          _id:      new Types.ObjectId(projectId),
          clientId: new Types.ObjectId(clientId),
        },
      },
      {
        $unwind: {
          path: "$MaterialAvailable",
          preserveNullAndEmptyArrays: false,
        },
      },
      shownBatchesMatch(includeUsedUp),
    ];

    // Add same section filtering for count
    if (sectionId && sectionId !== 'all-sections') {
      let sectionIdMatchCondition: any;
      
      if (sectionId.includes(',')) {
        sectionIdMatchCondition = { "MaterialAvailable.sectionId": { $in: sectionId.split(',') } };
      } else {
        sectionIdMatchCondition = { "MaterialAvailable.sectionId": sectionId };
      }
      
      countPipeline.push({
        $match: {
          $or: [
            sectionIdMatchCondition,
            { "MaterialAvailable.sectionId": { $exists: false } },
            { "MaterialAvailable.sectionId": null }
          ]
        }
      } as any);
    }

    countPipeline.push({ $count: "total" } as any);

    const [result, countResult] = await Promise.all([
      Projects.aggregate(pipeline),
      Projects.aggregate(countPipeline)
    ]);

    const totalItems = countResult.length > 0 ? countResult[0].total : 0;
    const totalPages = Math.ceil(totalItems / limit);

    if (!result || result.length === 0) {
      const projectExists = await Projects.findOne({
        _id:      new Types.ObjectId(projectId),
        clientId: new Types.ObjectId(clientId),
      });

      if (!projectExists) {
        return NextResponse.json({ message: "Project not found" }, { status: 404 });
      }

      const emptyResponse = {
        success:           true,
        message:           sectionId ? "No materials found for the specified section" : "No materials found for this project",
        MaterialAvailable: [],
        pagination: {
          currentPage: page,
          totalPages: 0,
          totalItems: 0,
          itemsPerPage: limit,
          hasNextPage: false,
          hasPrevPage: false
        }
      };

      return NextResponse.json(emptyResponse, { status: 200 });
    }

    const data = result[0];

    const responsePayload = {
      success:           true,
      message:           "Material available fetched successfully",
      MaterialAvailable: data.materials || [],
      pagination: {
        currentPage: page,
        totalPages,
        totalItems,
        itemsPerPage: limit,
        hasNextPage: page < totalPages,
        hasPrevPage: page > 1
      }
    };

    // Cache the base response (without live commitment status) with 24-hour expiration
    await safeRedisSetCache(cacheKey, JSON.stringify(responsePayload), 'EX', 86400);

    const responseWithCommitments = {
      ...responsePayload,
      MaterialAvailable: await attachCommitments(responsePayload.MaterialAvailable),
    };

    return NextResponse.json(responseWithCommitments, { status: 200 });
  } catch (error: unknown) {
    console.error("❌ Material GET Error:", error);
    return NextResponse.json(
      {
        success: false,
        message: "Unable to fetch MaterialAvailable",
        error: error instanceof Error ? error.message : String(error),
      },
      { status: 500 }
    );
  }
};

// ─── POST: Add or merge materials ────────────────────────────────────────────
const postMaterial = async (req: NextRequest) => {
  // Bearer token authentication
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
    await connect();
    const raw = await req.json();

    const materialItems: AddMaterialStockItem[] = Array.isArray(raw) ? raw : [raw];

    if (materialItems.length === 0) {
      return NextResponse.json({ success: false, error: "No materials provided" }, { status: 400 });
    }
    // "Partial" is checked on the whole purchase (Step 4): the app splits the
    // amount over the materials. A shop order is checked by the receive step, in paise.
    const partialRefused = receivingOrderId() ? null : partialPurchaseError(materialItems);

    for (const item of materialItems) {
      const denied = (await projectAccessError(session, item?.projectId))
        ?? ((item as any)?.clientId ? clientAccessError(session, (item as any).clientId) : null);
      if (denied) return denied;
    }

    // Who's submitting — attached to any PaymentCommitment created below.
    let commitmentCreatedBy: { userId?: string; fullName?: string; userType?: string } | undefined;
    const userDetailsHeaderForCommitment = req.headers.get('x-user-details');
    if (userDetailsHeaderForCommitment) {
      try {
        const parsed = JSON.parse(userDetailsHeaderForCommitment);
        commitmentCreatedBy = {
          userId: parsed._id || parsed.id || undefined,
          fullName: parsed.fullName ||
            (parsed.firstName && parsed.lastName ? `${parsed.firstName} ${parsed.lastName}` : parsed.firstName || parsed.lastName || parsed.name || undefined),
          userType: parsed.userType || undefined,
        };
      } catch {
        // Non-fatal — commitment is still created, just without createdBy.
      }
    }

    const results: Array<{
      input: Partial<AddMaterialStockItem>;
      success: boolean;
      action?: "merged" | "created";
      message?: string;
      material?: MaterialSubdoc;
      error?: string;
      warning?: string;
      conflict?: boolean;
    }> = [];

    // Partnership attribution of each item's amountPaid, looked up once per
    // project + payer since every item of one purchase shares them
    const attributionCache = new Map<string, Awaited<ReturnType<typeof resolvePaymentAttribution>>>();
    const ledgerResults: LedgerResult[] = [];
    const ledgerActor = resolveActor(req);
    // Returned to the caller so a received material order can link to its activity (vendor plan step 19)
    const createdActivityIds: string[] = [];

    for (const item of materialItems) {
      // Each item is saved on its own. An unexpected error on one item (a
      // database error, say) is answered for that item only, so the items
      // already saved keep their activity and the user knows not to add them
      // again. A request re-sent with the same requestId is answered from the
      // first one (withRequestId, at the end of this file).
      const resultsBefore = results.length;
      let itemWritten = false;
      try {
        const {
          projectId,
          materialName,
          unit,
          specs = {},
          qnt: rawQnt,
          perUnitCost: rawPerUnitCost,
          mergeIfExists = true,
          contractor_name,
          // No defaults — left undefined when the caller doesn't send payment info,
          // so the material isn't falsely marked as "unpaid".
          paymentStatus,
          amountPaid,
          billingDate: rawBillingDate,
          billImages: rawBillImages,
          materialImages: rawMaterialImages,
          commitmentDate: rawCommitmentDate,
          paidBy,
        } = item as AddMaterialStockItem;
        const hasPaymentInfo = paymentStatus !== undefined || amountPaid !== undefined;

        // Optional vendor bill photos from the payment step.
        const billImages = sanitizeBillImages(rawBillImages);

        // Optional site / material photos with location from the photo step.
        const materialImages = sanitizeMaterialImages(rawMaterialImages);

        // Optional vendor bill date — only stored when the caller sent a valid date.
        let billingDate: Date | undefined;
        if (rawBillingDate) {
          const parsed = new Date(rawBillingDate);
          if (Number.isNaN(parsed.getTime())) {
            results.push({ input: item, success: false, error: "billingDate must be a valid date" });
            continue;
          }
          billingDate = parsed;
        }

        // Commitment date — required (not optional, unlike billingDate) whenever
        // the vendor is left partially/unpaid, so there's always a promise date
        // for the reminder/overdue cron to track.
        let commitmentDate: Date | undefined;
        if (paymentStatus === 'partial' || paymentStatus === 'unpaid') {
          if (!rawCommitmentDate) {
            results.push({ input: item, success: false, error: "commitmentDate is required when paymentStatus is partial or unpaid" });
            continue;
          }
          const parsedCommitment = new Date(rawCommitmentDate);
          if (Number.isNaN(parsedCommitment.getTime())) {
            results.push({ input: item, success: false, error: "commitmentDate must be a valid date" });
            continue;
          }
          commitmentDate = parsedCommitment;
        }

        // 🔍 DEBUG: Log contractor_name extraction
        console.log('🏗️ Material Item Debug:', {
          materialName,
          contractor_name,
          hasContractorName: !!contractor_name,
          contractorNameType: typeof contractor_name,
          fullItem: item,
        });

        const resultBase = { input: item, success: false };

        const qnt         = typeof rawQnt         === "string" ? Number(rawQnt)         : rawQnt;
        const perUnitCost = typeof rawPerUnitCost  === "string" ? Number(rawPerUnitCost) : rawPerUnitCost;
        const totalCost   = perUnitCost * qnt;

        if (!Types.ObjectId.isValid(projectId)) {
          results.push({ ...resultBase, error: "Invalid project ID format" });
          continue;
        }

        if (!projectId || !materialName || !unit) {
          results.push({ ...resultBase, error: "projectId, materialName and unit are required" });
          continue;
        }

        if (typeof qnt !== "number" || Number.isNaN(qnt)) {
          results.push({ ...resultBase, error: "qnt must be a number" });
          continue;
        }

        if (typeof perUnitCost !== "number" || Number.isNaN(perUnitCost)) {
          results.push({ ...resultBase, error: "perUnitCost must be a number" });
          continue;
        }

        if (qnt <= 0) {
          results.push({ ...resultBase, error: "Quantity must be greater than 0" });
          continue;
        }

        if (perUnitCost < 0) {
          results.push({ ...resultBase, error: "Per unit cost cannot be negative" });
          continue;
        }

        const paymentRefused =
          paymentEntryError(paymentStatus, amountPaid, totalCost, { partialCheckedElsewhere: true }) ??
          (paymentStatus === "partial" ? partialRefused : null);
        if (paymentRefused) {
          results.push({ ...resultBase, error: paymentRefused });
          continue;
        }

        const project = await Projects.findById(projectId);
        if (!project) {
          results.push({ ...resultBase, error: "project not found" });
          continue;
        }

        const attributionKey = `${projectId}:${JSON.stringify(paidBy ?? null)}`;
        let attribution = attributionCache.get(attributionKey);
        if (!attribution) {
          attribution = await resolvePaymentAttribution(projectId, paidBy);
          attributionCache.set(attributionKey, attribution);
        }
        if (!attribution.ok) {
          results.push({ ...resultBase, error: attribution.error });
          continue;
        }
        const paidNow = Number(amountPaid) || 0;
        const ledgerLabel = contractor_name ? `${materialName} — ${contractor_name}` : materialName;

        // ── Merge into an existing batch, or create a new one ───────────────
        // A purchase merges only into a batch of the same material, price and
        // vendor (capitals and extra spaces ignored; no vendor only with no
        // vendor), that still has stock, and that no stock was moved out of or
        // into (rule B). The merge is one update that checks the batch still has
        // the values read, so a payment or edit at the same moment is never
        // overwritten (rule G).
        type MergeAttempt =
          | { kind: "create" }
          | { kind: "merged"; existing: StoredBatch; newQnt: number; newTotalCost: number };
        let mergeOutcome: MergeAttempt;
        try {
          mergeOutcome = await retryOnConflict<MergeAttempt>(async () => {
            if (!mergeIfExists) return { kind: "create" };
            const fresh = (await Projects.findById(projectId).select("MaterialAvailable").lean()) as StoredProject | null;
            const candidates = (fresh?.MaterialAvailable || []).filter(
              (m) =>
                m.name === materialName &&
                m.unit === unit &&
                JSON.stringify(m.specs || {}) === JSON.stringify(specs) &&
                Number(m.perUnitCost || 0) === Number(perUnitCost) &&
                vendorKey(m.contractor_name) === vendorKey(contractor_name) &&
                !isUsedUp(m) &&
                !hasMovedStock(m)
            );
            // A shop order's batch is its bill: a matching purchase becomes a new batch (R3)
            const fromOrders = candidates.length ? await ordersOfBatches(candidates) : new Map();
            const existing = candidates.find((m) => !fromOrders.has(String(m._id)));
            if (!existing) return { kind: "create" };

            const newQnt = Number(existing.qnt || 0) + qnt;
            const newTotalCost = Number(existing.totalCost || 0) + totalCost;
            const set: Record<string, unknown> = {
              "MaterialAvailable.$[b].qnt": newQnt,
              "MaterialAvailable.$[b].totalCost": newTotalCost,
            };
            const merged: StoredBatch = { ...existing, qnt: newQnt, totalCost: newTotalCost };

            // Accumulate the vendor payment across the merged batches and re-derive the
            // overall status against the new combined total cost, so a fully-paid batch
            // merged with an unpaid one correctly becomes "partial". Only do this when
            // payment info exists on either side — otherwise the merged entry stays
            // undefined (no payment recorded).
            const existingHasPayment = existing.amountPaid != null || existing.paymentStatus != null;
            if (hasPaymentInfo || existingHasPayment) {
              merged.amountPaid = Number(existing.amountPaid || 0) + paidNow;
              merged.paymentStatus = paymentStatusFor(newTotalCost, merged.amountPaid);
              set["MaterialAvailable.$[b].amountPaid"] = merged.amountPaid;
              set["MaterialAvailable.$[b].paymentStatus"] = merged.paymentStatus;
            }

            // A new batch's bill date supersedes the old one on merge (latest bill wins);
            // when the new batch has no bill date the existing one is kept.
            if (billingDate) {
              merged.billingDate = billingDate;
              set["MaterialAvailable.$[b].billingDate"] = billingDate;
            }
            // Bill photos accumulate instead of replacing — each merged batch had its
            // own vendor bill, and all of them stay auditable on the stock entry.
            if (billImages.length > 0) {
              merged.billImages = mergeBillImages(existing.billImages as BillImage[] | undefined, billImages);
              set["MaterialAvailable.$[b].billImages"] = merged.billImages;
            }
            if (materialImages.length > 0) {
              merged.materialImages = mergeMaterialImages(existing.materialImages as unknown[] | undefined, materialImages);
              set["MaterialAvailable.$[b].materialImages"] = merged.materialImages;
            }

            const written = await Projects.updateOne(
              { _id: new Types.ObjectId(projectId), MaterialAvailable: { $elemMatch: unchangedSince(existing, BATCH_STATE_FIELDS) } },
              { $set: set, $inc: { spent: totalCost } },
              { arrayFilters: [{ "b._id": existing._id }] }
            );
            if (written.matchedCount === 0) return "conflict";
            return { kind: "merged", existing: merged, newQnt, newTotalCost };
          });
        } catch (error) {
          if (error instanceof ConflictError) {
            results.push({ ...resultBase, error: error.message, conflict: true });
            continue;
          }
          throw error;
        }

        if (mergeOutcome.kind === "merged") {
          itemWritten = true;
          const { existing, newQnt, newTotalCost } = mergeOutcome;
          {
            // Track/clear the payment commitment for this batch against its
            // freshly-recomputed merged status. Never let a commitment-tracking
            // hiccup fail an otherwise-successful material merge.
            try {
              const mergedAmountDue = dueOf(existing);
              if (existing.paymentStatus === 'full') {
                await autoResolveCommitment('material', existing._id!, 'paid_full');
              } else if (existing.paymentStatus === 'partial' || existing.paymentStatus === 'unpaid') {
                if (commitmentDate) {
                  // commitmentDate is guaranteed present here whenever the
                  // incoming item's own paymentStatus is partial/unpaid
                  // (validated above) — creates or updates the open commitment.
                  await upsertCommitment({
                    clientId: project.clientId,
                    projectId: project._id,
                    projectName: project.name,
                    entityType: 'material',
                    entityId: existing._id!,
                    entityLabel: materialName,
                    vendorName: contractor_name || existing.contractor_name || undefined,
                    amountDue: mergedAmountDue,
                    totalCost: newTotalCost,
                    commitmentDate,
                    createdBy: commitmentCreatedBy,
                  });
                } else {
                  // The merge only became partial because of the pre-existing
                  // batch's debt (incoming item was fully paid) — no new date to
                  // record. Just refresh the amount on any open commitment.
                  await refreshCommitmentAmountIfActive('material', existing._id!, mergedAmountDue, newTotalCost);
                }
              }
            } catch (commitmentError) {
              console.error('⚠️ Payment commitment tracking failed for merged batch (non-fatal):', commitmentError);
            }

            // Only this purchase's payment — the merged batch's earlier payments
            // were attributed when they were made
            ledgerResults.push(
              await recordAttributedPayments(
                attribution.value,
                [{
                  category: "material",
                  amount: paidNow,
                  sourceIds: [existing._id],
                  label: ledgerLabel,
                  description: `Paid with ${qnt} ${unit} of ${materialName}`,
                }],
                ledgerActor
              )
            );

            results.push({
              ...resultBase,
              success: true,
              action:  "merged",
              message: `Merged ${qnt} ${unit} of ${materialName}. Total now: ${newQnt} ${unit}`,
              material: existing as MaterialSubdoc,
            });
          }

          continue;
        }

        // ── Create new entry ─────────────────────────────────────────────────
        const newMaterial: MaterialSubdoc = {
          _id:           new Types.ObjectId(),
          name:          materialName,
          unit,
          specs:         specs || {},
          qnt:           Number(qnt),
          perUnitCost:   Number(perUnitCost),
          totalCost:     Number(totalCost),
          contractor_name: contractor_name || undefined,
          // Set only while the server receives a shop order (never from the request)
          ...(receivingOrderId() ? { orderId: receivingOrderId() } : {}),
          // Only record payment when the caller sent it; otherwise leave undefined.
          ...(hasPaymentInfo
            ? {
                // A material of a partial purchase that got its whole cost is paid in full
                paymentStatus: paymentStatus === 'partial'
                  ? paymentStatusFor(Number(totalCost), Number(amountPaid) || 0)
                  : paymentStatus || 'unpaid',
                amountPaid: Number(amountPaid) || 0,
              }
            : {}),
          ...(billingDate ? { billingDate } : {}),
          // Left undefined when no bill was uploaded, so the UI shows no bill section.
          ...(billImages.length > 0 ? { billImages } : {}),
          ...(materialImages.length > 0 ? { materialImages } : {}),
        };

        const updatedProject = await Projects.findByIdAndUpdate(
          projectId,
          {
            $push: { MaterialAvailable: newMaterial },
            $inc:  { spent: totalCost },
          },
          { new: true }
        );

        if (updatedProject) {
          itemWritten = true;
          if (newMaterial.paymentStatus === 'partial' || newMaterial.paymentStatus === 'unpaid') {
            try {
              await upsertCommitment({
                clientId: project.clientId,
                projectId: project._id,
                projectName: project.name,
                entityType: 'material',
                entityId: newMaterial._id!,
                entityLabel: materialName,
                vendorName: contractor_name || undefined,
                amountDue: Math.max(0, totalCost - Number(newMaterial.amountPaid || 0)),
                totalCost,
                // Guaranteed present — required above whenever paymentStatus is partial/unpaid.
                commitmentDate: commitmentDate!,
                createdBy: commitmentCreatedBy,
              });
            } catch (commitmentError) {
              console.error('⚠️ Payment commitment tracking failed for new batch (non-fatal):', commitmentError);
            }
          }

          ledgerResults.push(
            await recordAttributedPayments(
              attribution.value,
              [{
                category: "material",
                amount: paidNow,
                sourceIds: [newMaterial._id],
                label: ledgerLabel,
                description: `Paid with ${qnt} ${unit} of ${materialName}`,
              }],
              ledgerActor
            )
          );

          results.push({
            ...resultBase,
            success: true,
            action:  "created",
            message: `Created new batch: ${qnt} ${unit} of ${materialName}`,
            material: newMaterial,
          });
        } else {
          results.push({ ...resultBase, success: false, error: "Failed to create material" });
        }
      } catch (itemError) {
        console.error("Error saving one purchase item:", itemError);
        if (results.length === resultsBefore) {
          const label = describeItem(item);
          const reason = itemError instanceof Error ? itemError.message : String(itemError);
          results.push(
            itemWritten
              ? { input: item, success: true, warning: `${label} was saved, but finishing it failed: ${reason}` }
              : { input: item, success: false, error: `Not saved: ${label} (${reason}). Add only this material again.` }
          );
        }
      }
    }

    // ✅ CREATE MATERIAL ACTIVITY ENTRIES for successful imports
    console.log('\n========================================');
    console.log('📝 CREATING MATERIAL ACTIVITY ENTRIES');
    console.log('========================================');
    
    try {
      // Get user info from request headers
      const userDetailsHeader = req.headers.get('x-user-details');
      let user = {
        userId: 'unknown',
        fullName: 'Unknown User',
        userType: undefined as string | undefined // Add userType field
      };
      
      if (userDetailsHeader) {
        try {
          const userDetails = JSON.parse(userDetailsHeader);
          user = {
            userId: userDetails._id || userDetails.id || 'unknown',
            fullName: userDetails.fullName || 
                     (userDetails.firstName && userDetails.lastName 
                         ? `${userDetails.firstName} ${userDetails.lastName}` 
                         : userDetails.firstName || userDetails.lastName || userDetails.name || 'Unknown User'),
            userType: userDetails.userType || undefined // Extract userType from header
          };
        } catch (parseError) {
          console.warn('⚠️ Failed to parse user details from header:', parseError);
        }
      }
      
      // Group successful results by projectId
      const successfulByProject = new Map<string, typeof results>();
      
      for (const result of results) {
        if (result.success && result.input.projectId) {
          const projectId = result.input.projectId;
          if (!successfulByProject.has(projectId)) {
            successfulByProject.set(projectId, []);
          }
          successfulByProject.get(projectId)!.push(result);
        }
      }
      
      // Create MaterialActivity for each project
      for (const [projectId, projectResults] of Array.from(successfulByProject.entries())) {
        try {
          const project = await Projects.findById(projectId);
          if (!project) {
            console.warn(`⚠️ Project ${projectId} not found for activity logging`);
            continue;
          }
          
          // Get clientId from project
          const clientId = project.clientId;
          
          // Create materials array for activity
          const materials = projectResults.map(result => {
            const billImages = sanitizeBillImages(result.input.billImages);
            const materialImages = sanitizeMaterialImages(result.input.materialImages);
            // This purchase's own numbers, taken from the request. When the purchase was
            // merged into an existing batch, result.material is the merged batch, whose
            // qnt/totalCost/billingDate cover earlier purchases too.
            const purchaseQnt = Number(result.input.qnt) || Number(result.material?.qnt) || 0;
            const purchaseRate = Number(result.input.perUnitCost) || Number(result.material?.perUnitCost) || 0;
            const purchaseCost = purchaseQnt * purchaseRate;
            const purchaseBillingDate = result.input.billingDate ? new Date(result.input.billingDate) : undefined;
            const hasPayment = result.input.paymentStatus !== undefined || result.input.amountPaid !== undefined;
            return {
              name: result.material?.name || result.input.materialName || 'Unknown',
              unit: result.material?.unit || result.input.unit || 'unit',
              specs: result.material?.specs || result.input.specs || {},
              qnt: purchaseQnt,
              perUnitCost: purchaseRate,
              totalCost: purchaseCost,
              cost: purchaseCost, // For backward compatibility
              contractor_name: result.input.contractor_name || result.material?.contractor_name || undefined, // ✅ NEW: Include contractor_name
              billingDate: purchaseBillingDate && !Number.isNaN(purchaseBillingDate.getTime()) ? purchaseBillingDate : undefined,
              // This purchase's vendor payment, so purchase reports can show it per bill
              ...(hasPayment
                ? { paymentStatus: result.input.paymentStatus, amountPaid: Number(result.input.amountPaid) || 0 }
                : {}),
              // 🧾 Bill photos from the payment step. Taken from the request input rather
              // than result.material because a merged batch's stored list also carries
              // bills from earlier purchases, which don't belong to this activity.
              billImages: billImages.length > 0 ? billImages : undefined,
              materialImages: materialImages.length > 0 ? materialImages : undefined,
              addedAt: new Date(),
            };
          });

          const totalCost = materials.reduce((sum, m) => sum + (m.cost || 0), 0);
          const materialCount = materials.length;

          // ✅ NEW: Extract contractor_name from first material (if available)
          const contractor_name = materials[0]?.contractor_name || undefined;

          // 🧾 One vendor bill normally covers the whole batch, so mirror the union
          // of every material's bills onto the activity for the notification feed.
          const activityBillImages = materials.reduce<BillImage[]>(
            (acc, m) => mergeBillImages(acc, m.billImages || []),
            []
          );

          const activityMaterialImages = materials.reduce<any[]>(
            (acc, m) => mergeMaterialImages(acc, m.materialImages || []),
            []
          );
          
          // 🔍 DEBUG: Log contractor_name before creating activity
          console.log('🏗️ MaterialActivity Payload Debug:', {
            projectId,
            materialCount,
            contractor_name,
            hasContractorName: !!contractor_name,
            firstMaterialContractorName: materials[0]?.contractor_name,
            allMaterialsContractorNames: materials.map(m => m.contractor_name),
          });
          
          // Create material activity payload
          const materialActivityPayload = {
            clientId: String(clientId),
            projectId: String(projectId),
            projectName: project.name || 'Unknown Project',
            materials: materials,
            message: materialCount === 1
              ? `Added ${materials[0].qnt} ${materials[0].unit} of ${materials[0].name}`
              : `Added ${materialCount} materials to project`,
            activity: 'imported' as const,
            date: new Date().toISOString(),
            user: user,
            contractor_name: contractor_name, // ✅ NEW: Include contractor_name at activity level
            // Omitted entirely when no bill was uploaded, so the card hides its bill row
            ...(activityBillImages.length > 0 ? { billImages: activityBillImages } : {}),
            ...(activityMaterialImages.length > 0 ? { materialImages: activityMaterialImages } : {}),
          };
          
          console.log(`📦 Creating MaterialActivity for project ${projectId}:`, {
            materialCount,
            totalCost,
            projectName: project.name
          });
          
          const materialActivity = new MaterialActivity(materialActivityPayload);
          await materialActivity.save();
          createdActivityIds.push(String(materialActivity._id));

          // The same purchase as bills and payments (plan step 10). A shop order's
          // receipt makes its own bill, so a purchase made while receiving makes none.
          if (!receivingOrderId()) {
            await mirrorPurchase({
              clientId,
              projectId,
              anchorId: String(materialActivity._id),
              userId: (session as { loginUserId?: string }).loginUserId,
              billDate: new Date(),
              lines: projectResults.map((r) => {
                const q = Number(r.input.qnt) || Number(r.material?.qnt) || 0;
                const rate = Number(r.input.perUnitCost) || Number(r.material?.perUnitCost) || 0;
                return {
                  batchId: String(r.material?._id),
                  name: r.material?.name || r.input.materialName || "Unknown",
                  unit: r.material?.unit || r.input.unit || "unit",
                  specs: r.material?.specs || r.input.specs || {},
                  qty: q,
                  rate,
                  amount: q * rate,
                  vendorName: r.input.contractor_name || r.material?.contractor_name || undefined,
                  paid: Number(r.input.amountPaid) || 0,
                };
              }),
            });
          }
          
          console.log(`✅ MaterialActivity created: ${materialActivity._id}`);
          
          // Invalidate material activity cache
          const activityKeys = await safeRedisKeysCache(`materialActivity:*`);
          if (activityKeys.length > 0) {
            await safeRedisDelCache(...activityKeys);
            console.log(`🗑️ Invalidated ${activityKeys.length} material activity cache keys`);
          }
          
          // Send notification (async, don't wait for it)
          notifyMaterialActivityCreated(materialActivity)
            .then(result => {
              if (result.success) {
                console.log(`✅ Material import notification completed: ${result.deliveredCount}/${result.recipientCount} delivered`);
              } else {
                console.error(`❌ Material import notification failed: ${result.errors.length} errors`);
              }
            })
            .catch(notifError => {
              console.error('⚠️ Notification error (non-critical):', notifError);
            });
            
        } catch (activityError) {
          console.error(`⚠️ Failed to create MaterialActivity for project ${projectId}:`, activityError);
          // Don't fail the request if activity creation fails
        }
      }
      
      console.log('✅ Material activity creation completed');
      console.log('========================================\n');
      
    } catch (activityError) {
      console.error('⚠️ Material activity creation error (non-critical):', activityError);
      // Don't fail the request if activity creation fails
    }

    // Rule I: delete the material cache entries of every project this request
    // bought for. They are not rewritten with the full stock list: that list
    // would include used-up batches and ignore each entry's page and filters.
    try {
      const touchedProjects = new Set(results.filter((r) => r.success && r.input.projectId).map((r) => String(r.input.projectId)));
      for (const touched of touchedProjects) {
        await invalidateCachePattern(`material:${touched}:*`);
        await safeRedisDelCache(`project:${touched}`);
      }
      await invalidateCachePattern(`projects:*`);
    } catch (cacheError) {
      console.error('❌ Cache invalidation after material add failed:', cacheError);
    }

    // Old apps read success and results[i].success; saved, the counts and the
    // message say plainly which items to add again
    const answered = results.map((r) => ({ ...r, saved: r.success }));
    const failed = answered.filter((r) => !r.saved);
    const savedCount = answered.length - failed.length;
    return NextResponse.json(
      {
        success: true,
        results: answered,
        savedCount,
        failedCount: failed.length,
        ...(failed.length > 0
          ? {
              message:
                savedCount > 0
                  ? `${savedCount} of ${answered.length} materials were saved. Add only ${failed.map((r) => describeItem(r.input)).join(", ")} again.`
                  : `No material was saved. Nothing needs to be removed before trying again.`,
            }
          : {}),
        partnershipLedger: combineLedgerResults(ledgerResults),
        activityIds: createdActivityIds,
      },
      { status: 200 }
    );
  } catch (error: unknown) {
    console.error("Error in material-available POST:", error);
    return NextResponse.json(
      {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      },
      { status: 500 }
    );
  }
};

// PUT /api/material (replace the whole MaterialAvailable array) was removed in
// Step 3A: no app called it, and it could overwrite every bill and payment.

type RouteAnswer = { kind: "answer"; response: NextResponse };
const answer = (body: Record<string, unknown>, status: number): RouteAnswer => ({
  kind: "answer",
  response: NextResponse.json(body, { status }),
});
const conflictAnswer = (error: unknown): NextResponse | null =>
  error instanceof ConflictError ? NextResponse.json({ success: false, message: error.message }, { status: 409 }) : null;

// ─── PATCH: Edit a single MaterialAvailable entry (only if unused) ───────────
export const PATCH = async (req: NextRequest) => {
  // Bearer token authentication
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
    const projectId  = searchParams.get("projectId");
    const materialId = searchParams.get("materialId");

    if (!projectId || !materialId) {
      return NextResponse.json(
        { success: false, message: "Project ID and Material ID are required" },
        { status: 400 }
      );
    }

    if (!Types.ObjectId.isValid(projectId) || !Types.ObjectId.isValid(materialId)) {
      return NextResponse.json(
        { success: false, message: "Invalid project ID or material ID format" },
        { status: 400 }
      );
    }
    const denied = await projectAccessError(session, projectId);
    if (denied) return denied;

    await connect();

    // Only these fields can be edited; billAmount and payment fields never come from the app
    const body = await req.json();
    const { name, unit, qnt: rawQnt, perUnitCost: rawPerUnitCost, specs, contractor_name } = body || {};

    // ── Validate provided numeric fields (mirror POST rules) ──
    const qnt = rawQnt !== undefined
      ? (typeof rawQnt === "string" ? Number(rawQnt) : rawQnt)
      : undefined;
    const perUnitCost = rawPerUnitCost !== undefined
      ? (typeof rawPerUnitCost === "string" ? Number(rawPerUnitCost) : rawPerUnitCost)
      : undefined;

    if (qnt !== undefined && (typeof qnt !== "number" || Number.isNaN(qnt) || qnt <= 0)) {
      return NextResponse.json(
        { success: false, message: "Quantity must be a number greater than 0" },
        { status: 400 }
      );
    }

    if (perUnitCost !== undefined && (typeof perUnitCost !== "number" || Number.isNaN(perUnitCost) || perUnitCost < 0)) {
      return NextResponse.json(
        { success: false, message: "Per unit cost cannot be negative" },
        { status: 400 }
      );
    }

    // Read, check, and write only if the batch still has the values read (rule G)
    let editedFrom: StoredBatch | undefined;
    let outcome: RouteAnswer | { kind: "saved"; material: StoredBatch; projectInfo: StoredProject };
    try {
      outcome = await retryOnConflict(async () => {
        const project = (await Projects.findById(projectId).select("name clientId MaterialAvailable MaterialUsed").lean()) as StoredProject | null;
        if (!project) return answer({ success: false, message: "Project not found" }, 404);

        const target = (project.MaterialAvailable || []).find((m) => String(m._id) === materialId);
        if (!target) return answer({ success: false, message: "Material not found" }, 404);

        // Rule B: stock moved to or from another site keeps its bill as it is
        if (hasMovedStock(target)) return answer({ success: false, message: movedMessage(target) }, 409);

        // A shop order's batch: its quantity and price are the order's bill (R3)
        if (qnt !== undefined || perUnitCost !== undefined) {
          const ref = await orderOfBatch(target);
          if (ref) {
            return answer(
              { success: false, message: `This stock came from ${orderLabel(ref)}, so its quantity and price come from the order and can't be edited here.` },
              409
            );
          }
        }

        // ── Unused guard: block editing if this material has already been used ──
        // Usage entries match imported entries by name + unit (no batch _id reference)
        const hasBeenUsed = ((project.MaterialUsed || []) as MaterialSubdoc[]).some(
          (u) => u.name === target.name && u.unit === target.unit
        );
        if (hasBeenUsed) return answer({ success: false, message: "Cannot edit stock that has already been used" }, 409);

        // Step 10: a purchase with a payment on its bill is not edited: the payment is reversed first
        const changesMoney =
          qnt !== undefined || perUnitCost !== undefined || (contractor_name !== undefined && vendorKey(contractor_name) !== vendorKey(target.contractor_name));
        if (changesMoney) {
          const blocked = await billPaymentBlock(project.clientId, target._id, "edit");
          if (blocked) return answer({ success: false, message: blocked }, 409);
        }
        editedFrom = target;

        // ── Apply changes ──
        const edited: StoredBatch = { ...target };
        const set: Record<string, unknown> = {};
        const unset: Record<string, ""> = {};
        if (name !== undefined) set["MaterialAvailable.$[b].name"] = edited.name = name;
        if (unit !== undefined) set["MaterialAvailable.$[b].unit"] = edited.unit = unit;
        if (specs !== undefined) set["MaterialAvailable.$[b].specs"] = edited.specs = specs;
        if (contractor_name !== undefined) {
          if (contractor_name) set["MaterialAvailable.$[b].contractor_name"] = edited.contractor_name = contractor_name;
          else {
            unset["MaterialAvailable.$[b].contractor_name"] = "";
            delete edited.contractor_name;
          }
        }
        if (qnt !== undefined) set["MaterialAvailable.$[b].qnt"] = edited.qnt = Number(qnt);
        if (perUnitCost !== undefined) set["MaterialAvailable.$[b].perUnitCost"] = edited.perUnitCost = Number(perUnitCost);

        const oldTotalCost = Number(target.totalCost || 0);
        const newTotalCost = Number(edited.qnt || 0) * Number(edited.perUnitCost || 0);
        set["MaterialAvailable.$[b].totalCost"] = edited.totalCost = newTotalCost;

        // The payment status is worked out again from the new total, and the
        // total can't go below what was already paid to the vendor
        if (target.paymentStatus != null) {
          const paid = Number(target.amountPaid) || 0;
          if (newTotalCost < paid - MONEY_SLACK) {
            return answer(
              {
                success: false,
                message: `The new total ₹${newTotalCost.toLocaleString("en-IN")} is below the ₹${paid.toLocaleString("en-IN")} already paid for this purchase`,
              },
              400
            );
          }
          set["MaterialAvailable.$[b].paymentStatus"] = edited.paymentStatus = paymentStatusFor(newTotalCost, paid);
        }

        const written = await Projects.updateOne(
          { _id: project._id, MaterialAvailable: { $elemMatch: unchangedSince(target, BATCH_STATE_FIELDS) } },
          {
            $set: set,
            ...(Object.keys(unset).length ? { $unset: unset } : {}),
            // Keep project.spent consistent with the cost delta
            $inc: { spent: newTotalCost - oldTotalCost },
          },
          { arrayFilters: [{ "b._id": target._id }] }
        );
        if (written.matchedCount === 0) return "conflict";
        return { kind: "saved", material: edited, projectInfo: project };
      });
    } catch (error) {
      const conflict = conflictAnswer(error);
      if (conflict) return conflict;
      throw error;
    }
    if (outcome.kind === "answer") return outcome.response;
    const { material } = outcome;

    // The bills follow the new total or vendor (nothing was paid on them)
    if (
      editedFrom &&
      (Number(editedFrom.totalCost) !== Number(material.totalCost) || vendorKey(editedFrom.contractor_name) !== vendorKey(material.contractor_name))
    ) {
      await mirrorBatchEdited({
        clientId: outcome.projectInfo.clientId as never,
        projectId,
        batch: material as never,
        userId: (session as { loginUserId?: string }).loginUserId,
      });
    }

    // Keep the promise (PaymentCommitment) in step with the new bill
    try {
      if (material.paymentStatus === "full") {
        await autoResolveCommitment("material", material._id, "paid_full");
      } else if (material.paymentStatus === "partial" || material.paymentStatus === "unpaid") {
        await refreshCommitmentAmountIfActive("material", material._id, dueOf(material), billOf(material));
      }
    } catch (commitmentError) {
      console.error("⚠️ Payment commitment update after edit failed (non-fatal):", commitmentError);
    }

    // Invalidate cache for this project (same as DELETE)
    await invalidateCachePattern(`material:${projectId}:*`);
    await safeRedisDelCache(`project:${projectId}`);
    await invalidateCachePattern(`projects:*`);

    return NextResponse.json(
      {
        success:  true,
        message:  "Material updated successfully",
        material,
      },
      { status: 200 }
    );
  } catch (error: unknown) {
    console.log(error);
    return NextResponse.json(
      {
        success: false,
        message: "Unable to update material",
        error: error instanceof Error ? error.message : String(error),
      },
      { status: 500 }
    );
  }
};

// ─── DELETE: Remove a material from MaterialAvailable ────────────────────────
export const DELETE = async (req: NextRequest) => {
  // Bearer token authentication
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
    const projectId  = searchParams.get("projectId");
    const materialId = searchParams.get("materialId");

    if (!projectId || !materialId) {
      return NextResponse.json(
        { success: false, message: "Project ID and Material ID are required" },
        { status: 400 }
      );
    }

    if (!Types.ObjectId.isValid(projectId) || !Types.ObjectId.isValid(materialId)) {
      return NextResponse.json(
        { success: false, message: "Invalid project ID or material ID format" },
        { status: 400 }
      );
    }
    const denied = await projectAccessError(session, projectId);
    if (denied) return denied;

    await connect();

    // Read, check, and remove only this batch, only if it still has the values
    // read (rule G). Never rewrite the whole MaterialAvailable list.
    let outcome: RouteAnswer | { kind: "deleted"; materialAvailable: StoredBatch[] };
    let deletedClientId: unknown;
    try {
      outcome = await retryOnConflict(async () => {
        const project = (await Projects.findById(projectId).select("clientId MaterialAvailable").lean()) as StoredProject | null;
        if (!project) return answer({ success: false, message: "Project not found" }, 404);

        const target = (project.MaterialAvailable || []).find((m) => String(m._id) === materialId);
        if (!target) return answer({ success: false, message: "Material not found" }, 404);

        // A shop order's batch is never deleted: the order's payments are compared with it (R3)
        const ref = await orderOfBatch(target);
        if (ref) {
          return answer(
            { success: false, message: `This stock came from ${orderLabel(ref)}, so it can't be deleted: its bill and payments stay with the order.` },
            409
          );
        }

        // Step 10: a purchase with a payment on its bill is not deleted: the payment is reversed first
        const paidBlock = await billPaymentBlock(project.clientId, target._id, "delete");
        if (paidBlock) return answer({ success: false, message: paidBlock }, 409);
        deletedClientId = project.clientId;

        // Rule F: a due on stock that was partly used or moved can't be deleted away
        const due = dueOf(target);
        if (due > 0 && wasUsedOrMoved(target)) {
          return answer(
            {
              success: false,
              message: `₹${due.toLocaleString("en-IN")} is still due on this purchase, and some of its stock was used or moved. Record the payment before deleting it.`,
            },
            409
          );
        }

        // Only what is left is taken off what the project spent (quantity × rate):
        // stock already used was really spent, and stock moved away was already moved
        const left = (Number(target.qnt) || 0) * (Number(target.perUnitCost) || 0);
        const updated = (await Projects.findOneAndUpdate(
          { _id: project._id, MaterialAvailable: { $elemMatch: unchangedSince(target, BATCH_STATE_FIELDS) } },
          { $pull: { MaterialAvailable: { _id: target._id } }, $inc: { spent: -left } },
          { new: true, projection: { MaterialAvailable: 1 } }
        ).lean()) as StoredProject | null;
        if (!updated) return "conflict";
        return { kind: "deleted", materialAvailable: updated.MaterialAvailable || [] };
      });
    } catch (error) {
      const conflict = conflictAnswer(error);
      if (conflict) return conflict;
      throw error;
    }
    if (outcome.kind === "answer") return outcome.response;

    // Its unpaid bills are cancelled, with the reason (plan step 10)
    if (deletedClientId) {
      await mirrorBatchDeleted(deletedClientId as never, materialId, (session as { loginUserId?: string }).loginUserId);
    }

    // The batch is gone, so its payments stop counting toward the partnership
    await voidLedgerForSource("material", [materialId], "Material batch deleted");

    // Its promise closes with it, so no reminder goes out for a deleted purchase (Step 5)
    try {
      await resolveCommitments("material", [materialId], "deleted");
    } catch (error) {
      console.error("Closing the promise of a deleted batch failed (non-fatal):", error);
    }

    // Invalidate cache for this project (DELETE method)
    await invalidateCachePattern(`material:${projectId}:*`);
    await safeRedisDelCache(`project:${projectId}`);
    await invalidateCachePattern(`projects:*`);

    return NextResponse.json(
      {
        success:           true,
        message:           "Material deleted successfully",
        MaterialAvailable: withoutUsedUp(outcome.materialAvailable),
      },
      { status: 200 }
    );
  } catch (error: unknown) {
    console.log(error);
    return NextResponse.json(
      {
        success: false,
        message: "Unable to delete material",
        error: error instanceof Error ? error.message : String(error),
      },
      { status: 500 }
    );
  }
};

// A request sent twice (same requestId) is done once; the second answer repeats the first (plan step 9)
export const POST = withRequestId("material", postMaterial);
