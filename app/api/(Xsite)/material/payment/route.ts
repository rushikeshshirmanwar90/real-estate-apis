import { mirrorPayment } from "@/lib/services/money/mirror";
import { withRequestId } from "@/lib/services/money/requestLog";
import { checkValidClient, type Session } from "@/lib/auth";
import { authErrorResponse, scopeAccessError } from "@/lib/auth/session";
import connect from "@/lib/db";
import { Projects } from "@/lib/models/Project";
import { NextRequest, NextResponse } from "next/server";
import { Types } from "mongoose";
import {
  safeRedisDelCache,
  safeRedisKeysCache,
} from "@/lib/utils/redis-helpers";
import {
  autoResolveCommitment,
  refreshCommitmentAmountIfActive,
} from "@/lib/services/paymentCommitmentService";
import {
  isStaffActivePartnerOnProject,
  LedgerPaymentLine,
  LedgerResult,
  recordAttributedPayments,
  resolveActor,
  resolvePaymentAttribution,
} from "@/lib/services/partnershipService";
import { notifyVendorOfPayment, rupees } from "@/lib/services/vendorPayments";
import { accountName } from "@/lib/services/orderService";
import { MaterialOrder } from "@/lib/models/Xsite/MaterialOrder";
import { ordersOfBatches } from "@/lib/services/orderBatches";
import { OrderBusyError } from "@/lib/services/orderLock";
import {
  completeSitePayment,
  copiedNote,
  orderOwes,
  SYNC_SLACK,
  syncOrderWithSite,
  unmatchedWarning,
  withOrderLocks,
  type SyncResult,
} from "@/lib/services/orderSiteSync";
import { logger } from "@/lib/utils/logger";
import { PAYMENT_METHODS } from "@/lib/models/Xsite/PayeePayment";
import {
  billOf,
  ConflictError,
  dueOf,
  MONEY_SLACK,
  paymentStatusFor,
  retryOnConflict,
  type PaymentStatus,
  type StoredBatch,
  type StoredProject,
  unchangedSince,
} from "@/lib/services/materialStock";

const cleanText = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 300) : undefined);
const cleanDate = (v: unknown) => {
  if (typeof v !== "string" && typeof v !== "number") return undefined;
  const d = new Date(v);
  return Number.isNaN(+d) || d.getTime() > Date.now() + 24 * 60 * 60 * 1000 ? undefined : d;
};

// POST /api/material/payment
// Records a vendor payment against one or more material batches (variants of a
// grouped material card). The incoming amount is distributed across the batches
// that still have an outstanding balance, and each batch's paymentStatus is
// recomputed against its own totalCost.
//
// body: { projectId, clientId, materialIds: string[], amountPaid: number, paidBy? }
// paidBy — who paid, when the project has a partnership (see partnershipService)
//
// Batches that came from a shop order (payments-plane.md, Step 3A R3): the
// orders are locked, what the shop account already paid is copied to the
// batches first, a share above what an order still owes is refused, and the
// payment reaches each order with exactly its share, once (orderSiteSync.ts).
const postMaterialPayment = async (request: NextRequest) => {
  let session: Session;
  try {
    session = await checkValidClient(request, ["user", "superadmin"]);
  } catch (error) {
    return authErrorResponse(error);
  }

  try {
    await connect();

    const body = await request.json();
    const { projectId, clientId, materialIds, amountPaid } = body || {};
    const denied = await scopeAccessError(session, { clientId, projectId });
    if (denied) return denied;

    if (
      session.kind === "user" &&
      session.userType === "staff" &&
      !(await isStaffActivePartnerOnProject(session.userId, String(projectId || "")))
    ) {
      return NextResponse.json(
        { success: false, error: "Forbidden" },
        { status: 403 }
      );
    }

    // ── Validation ────────────────────────────────────────────────────────
    if (!projectId || !Types.ObjectId.isValid(projectId)) {
      return NextResponse.json(
        { success: false, error: "Valid projectId is required" },
        { status: 400 }
      );
    }
    if (!clientId || !Types.ObjectId.isValid(clientId)) {
      return NextResponse.json(
        { success: false, error: "Valid clientId is required" },
        { status: 400 }
      );
    }
    if (!Array.isArray(materialIds) || materialIds.length === 0) {
      return NextResponse.json(
        { success: false, error: "materialIds must be a non-empty array" },
        { status: 400 }
      );
    }
    const payment = Number(amountPaid);
    if (!payment || Number.isNaN(payment) || payment <= 0) {
      return NextResponse.json(
        { success: false, error: "amountPaid must be a positive number" },
        { status: 400 }
      );
    }

    const attribution = await resolvePaymentAttribution(projectId, body?.paidBy);
    if (!attribution.ok) {
      return NextResponse.json({ success: false, error: attribution.error }, { status: 400 });
    }

    const idSet = new Set(materialIds.map((id: any) => String(id)));

    // Which of these batches came from shop orders
    const before = (await Projects.findOne({
      _id: new Types.ObjectId(projectId),
      clientId: new Types.ObjectId(clientId),
    })
      .select("MaterialAvailable._id MaterialAvailable.orderId")
      .lean()) as StoredProject | null;
    if (!before) {
      return NextResponse.json(
        { success: false, error: "Project not found or access denied" },
        { status: 404 }
      );
    }
    const orderOf = await ordersOfBatches((before.MaterialAvailable || []).filter((m) => idSet.has(String(m._id))));
    const orderIds = [...new Set([...orderOf.values()].map((r) => r.orderId))];
    const by =
      session.kind === "user"
        ? { byUserId: session.loginUserId, byName: await accountName(session) }
        : { byName: "Builder" };

    // ── Read, work out each batch's share, and write it only if nothing ───
    // changed in between (another payment, a purchase merged in, an edit).
    // On a change, read again and retry; after 3 tries answer 409.
    type Attempt =
      | { kind: "notFound" }
      | { kind: "noTargets" }
      | { kind: "alreadyPaid" }
      | { kind: "overOrderDue"; orderNo: string; due: number; shop: string }
      | {
          kind: "saved";
          project: StoredProject;
          targets: StoredBatch[];
          appliedAmount: number;
          batchUpdates: { id: string; amountPaid: number; paymentStatus: PaymentStatus }[];
          ledgerLines: LedgerPaymentLine[];
          orderShares: { orderId: string; amount: number }[];
          paymentId: string;
        };

    const run = async (lockToken: string | null): Promise<NextResponse> => {
      // What the shop account already paid goes to the batches first (R3 point 5)
      const copied: SyncResult[] = [];
      const warnings: string[] = [];
      for (const orderId of orderIds) {
        try {
          const synced = await syncOrderWithSite(orderId, by);
          if (synced?.copiedToSite) copied.push(synced);
          if (synced && !synced.matched) warnings.push(unmatchedWarning(synced));
        } catch (syncError) {
          logger.error("Copying shop payments before a site payment failed", { orderId, error: String(syncError) });
          warnings.push("Payments made through the shop account couldn't be checked just now, so this material may show more due than is owed.");
        }
      }

      let outcome: Attempt;
      try {
        outcome = await retryOnConflict<Attempt>(async () => {
          const project = (await Projects.findOne({
            _id: new Types.ObjectId(projectId),
            clientId: new Types.ObjectId(clientId),
          }).lean()) as StoredProject | null;
          if (!project) return { kind: "notFound" };

          // Only batches that already carry a recorded payment status participate, so
          // this stays consistent with what the card shows as "due".
          const targets = (project.MaterialAvailable || []).filter(
            (m) => idSet.has(String(m._id)) && m.paymentStatus != null
          );
          if (targets.length === 0) return { kind: "noTargets" };

          // Due = (billAmount ?? totalCost) − amountPaid: once some stock moved to
          // another site, the vendor is still owed the original bill.
          const totalDueBefore = targets.reduce((sum: number, m) => sum + dueOf(m), 0);
          if (totalDueBefore <= MONEY_SLACK) return { kind: "alreadyPaid" };

          // Clamp so an over-payment never exceeds what's actually owed.
          let remainingToApply = Math.min(payment, totalDueBefore);
          const appliedAmount = remainingToApply;

          // Distribute the payment across batches (fill each due in order)
          const batchUpdates: { id: string; amountPaid: number; paymentStatus: PaymentStatus }[] = [];
          // One partnership ledger line per batch, so deleting a batch voids only its share
          const ledgerLines: LedgerPaymentLine[] = [];
          const unchanged: Record<string, unknown>[] = [];
          const shareOf = new Map<string, number>();
          for (const m of targets) {
            if (remainingToApply <= MONEY_SLACK) break;
            const due = dueOf(m);
            if (due <= 0) continue;

            const applyHere = Math.min(due, remainingToApply);
            const newPaid = (Number(m.amountPaid) || 0) + applyHere;
            batchUpdates.push({ id: String(m._id), amountPaid: newPaid, paymentStatus: paymentStatusFor(billOf(m), newPaid) });
            ledgerLines.push({
              category: "material",
              amount: applyHere,
              sourceIds: [m._id],
              label: m.contractor_name ? `${m.name} — ${m.contractor_name}` : m.name,
              description: `Payment for ${m.name}`,
            });
            // orderPaymentRef too: a stopped payment's batches are stamped by the next lock holder
            unchanged.push({ MaterialAvailable: { $elemMatch: unchangedSince(m, ["amountPaid", "paymentStatus", "totalCost", "billAmount", "orderPaymentRef"]) } });
            const ref = orderOf.get(String(m._id));
            if (ref) shareOf.set(ref.orderId, (shareOf.get(ref.orderId) ?? 0) + applyHere);
            remainingToApply -= applyHere;
          }

          // Each order's share can't be more than the order still owes (R3 point 5)
          const orderShares = [...shareOf].map(([orderId, amount]) => ({ orderId, amount }));
          const paymentId = new Types.ObjectId().toString();
          if (orderShares.length > 0) {
            const orders = (await MaterialOrder.find({ _id: { $in: orderShares.map((o) => new Types.ObjectId(o.orderId)) } })
              .select("orderNo status items totals payment.amountPaid")
              .lean()) as unknown as (Parameters<typeof orderOwes>[0] & { _id: unknown; orderNo: string })[];
            for (const share of orderShares) {
              const order = orders.find((o) => String(o._id) === share.orderId);
              const due = order ? orderOwes(order).due : 0;
              if (Math.round(share.amount * 100) > due + SYNC_SLACK) {
                const shop = targets.find((m) => orderOf.get(String(m._id))?.orderId === share.orderId)?.contractor_name;
                return { kind: "overOrderDue", orderNo: order?.orderNo ?? "this order", due, shop: shop || "the shop" };
              }
            }
            // Step 1 of 3: the order notes the payment as pending, only while this request holds its lock
            for (const share of orderShares) {
              const noted = await MaterialOrder.updateOne(
                { _id: new Types.ObjectId(share.orderId), "paymentLock.token": lockToken },
                {
                  $push: {
                    "payment.pending": {
                      id: paymentId,
                      amount: Math.round(share.amount * 100),
                      projectId: project._id,
                      batchIds: batchUpdates.filter((u) => orderOf.get(u.id)?.orderId === share.orderId).map((u) => new Types.ObjectId(u.id)),
                      at: new Date(),
                    },
                  },
                }
              );
              if (noted.modifiedCount === 0) {
                await dropPending(orderShares, paymentId);
                throw new LockLostError();
              }
            }
          }

          // Update only the affected batches instead of project.save(): a full
          // save rewrites the whole document from what was read, and re-validates
          // every embedded document (legacy ones can fail and block the payment).
          const setOps: Record<string, unknown> = {};
          const arrayFilters: Record<string, unknown>[] = [];
          batchUpdates.forEach((u, i) => {
            setOps[`MaterialAvailable.$[b${i}].amountPaid`] = u.amountPaid;
            setOps[`MaterialAvailable.$[b${i}].paymentStatus`] = u.paymentStatus;
            // Step 2 of 3: the batches carry the payment's id
            if (orderOf.has(u.id)) setOps[`MaterialAvailable.$[b${i}].orderPaymentRef`] = paymentId;
            arrayFilters.push({ [`b${i}._id`]: new Types.ObjectId(u.id) });
          });
          const written = await Projects.updateOne(
            { _id: project._id, $and: unchanged },
            { $set: setOps },
            { arrayFilters }
          );
          if (written.matchedCount === 0) {
            await dropPending(orderShares, paymentId);
            return "conflict";
          }

          for (const u of batchUpdates) {
            const t = targets.find((m) => String(m._id) === u.id);
            if (!t) continue;
            t.amountPaid = u.amountPaid;
            t.paymentStatus = u.paymentStatus;
          }
          return { kind: "saved", project, targets, appliedAmount, batchUpdates, ledgerLines, orderShares, paymentId };
        });
      } catch (error) {
        if (error instanceof ConflictError || error instanceof LockLostError) {
          return NextResponse.json({ success: false, error: error.message }, { status: 409 });
        }
        throw error;
      }

      if (outcome.kind === "notFound") {
        return NextResponse.json(
          { success: false, error: "Project not found or access denied" },
          { status: 404 }
        );
      }
      if (outcome.kind === "noTargets") {
        return NextResponse.json(
          { success: false, error: "No payable material batches found" },
          { status: 404 }
        );
      }
      if (outcome.kind === "alreadyPaid") {
        // Paid off just now by what the shop account had already paid
        const shop = copied.length ? await shopNameOf(copied[0].orderId) : null;
        return NextResponse.json(
          {
            success: false,
            error: shop ? `Already paid to ${shop} through the shop account.` : "This material is already fully paid",
          },
          { status: 400 }
        );
      }
      if (outcome.kind === "overOrderDue") {
        return NextResponse.json(
          {
            success: false,
            error:
              outcome.due <= 0
                ? `Order ${outcome.orderNo} is already paid in full to ${outcome.shop}.`
                : `Order ${outcome.orderNo} still owes ${outcome.shop} only ${rupees(outcome.due)}. Enter that amount or less.`,
          },
          { status: 400 }
        );
      }
      const { project, targets, appliedAmount, batchUpdates, ledgerLines, orderShares, paymentId } = outcome;

      // The ledger and everything below run once, after the payment was saved,
      // so a retry above never records anything twice.
      let partnershipLedger: LedgerResult = { status: "skipped", count: 0 };
      if (batchUpdates.length > 0) {
        partnershipLedger = await recordAttributedPayments(
          attribution.value,
          ledgerLines,
          resolveActor(request, body)
        );

        // Step 3 of 3: each order adds exactly its share, once, and its shop is told.
        // If this fails, the payment stays pending on the order and the next
        // payment or the daily check finishes it.
        for (const share of orderShares) {
          try {
            const added = await completeSitePayment(share.orderId, { id: paymentId, amount: Math.round(share.amount * 100) }, by);
            if (added) {
              const order = (await MaterialOrder.findById(share.orderId).select("orderNo clientId vendorId").lean()) as
                | { orderNo: string; clientId: unknown; vendorId: unknown }
                | null;
              if (order) {
                void notifyVendorOfPayment(String(order.clientId), String(order.vendorId), Math.round(share.amount * 100), [{ orderNo: order.orderNo }]).catch(
                  (notifyError) => logger.error("Payment notification failed", { orderId: share.orderId, error: String(notifyError) })
                );
              }
            }
          } catch (orderError) {
            logger.error("A site payment couldn't be added to its shop order yet", { orderId: share.orderId, paymentId, error: String(orderError) });
            warnings.push("The payment is saved here. The shop order will show it after the next payment or by tomorrow.");
          }
        }

        // Auto-resolve/refresh any open payment commitment for each batch, in
        // line with its freshly recorded status. This request has no
        // commitmentDate of its own, so a still-partial batch only gets its
        // amount refreshed on an existing commitment — never creates a new one.
        for (const update of batchUpdates) {
          const batch = targets.find((t: any) => String(t._id) === update.id);
          if (!batch) continue;
          try {
            if (update.paymentStatus === 'full') {
              await autoResolveCommitment('material', update.id, 'paid_full');
            } else {
              await refreshCommitmentAmountIfActive('material', update.id, dueOf(batch), billOf(batch));
            }
          } catch (commitmentError) {
            console.error('⚠️ Payment commitment tracking failed (non-fatal):', commitmentError);
          }
        }
      }

      return answerSaved(project, appliedAmount, partnershipLedger, copied, warnings);
    };

    const answerSaved = async (
      project: StoredProject,
      appliedAmount: number,
      partnershipLedger: LedgerResult,
      copied: SyncResult[],
      warnings: string[]
    ): Promise<NextResponse> => {
      // The same payment as a PayeePayment on the bills of these batches (plan step 10)
      await mirrorPayment({
        clientId,
        batchIds: materialIds,
        amount: appliedAmount,
        // How, when and which reference the payment sheet sends (old apps send none: "other", today)
        method: PAYMENT_METHODS.includes(body?.method) ? body.method : undefined,
        note: cleanText(body?.note),
        reference: cleanText(body?.reference),
        date: cleanDate(body?.paymentDate),
        userId: (session as { loginUserId?: string }).loginUserId,
        requestId: typeof body?.requestId === "string" ? body.requestId : undefined,
      });

      // ── Recompute the aggregate for the affected batches ──────────────────
      const updated = (project.MaterialAvailable || []).filter((m: any) =>
        idSet.has(String(m._id))
      );
      // totalCost here is what was billed (billOf), so it matches the due shown
      const totalCost = updated.reduce((s: number, m) => s + billOf(m), 0);
      const totalPaid = updated.reduce(
        (s: number, m: any) => s + (Number(m.amountPaid) || 0),
        0
      );
      const amountRemaining = Math.max(0, totalCost - totalPaid);
      const paymentStatus = paymentStatusFor(totalCost, totalPaid);

      // ── Invalidate caches so the next fetch reflects the new payment ──────
      try {
        const materialKeys = await safeRedisKeysCache(`material:${project._id}:*`);
        if (materialKeys.length > 0) await safeRedisDelCache(...materialKeys);
        await safeRedisDelCache(`project:${project._id}`);
      } catch (cacheError) {
        console.error("⚠️ Cache invalidation error (non-critical):", cacheError);
      }

      return NextResponse.json({
        success: true,
        message: [`Recorded payment of ₹${appliedAmount.toLocaleString("en-IN")}`, copiedNote(copied)].filter(Boolean).join(". "),
        data: {
          appliedAmount,
          amountPaid: totalPaid,
          totalCost,
          amountRemaining,
          paymentStatus,
          partnershipLedger,
          copiedFromShop: copied.map((r) => ({ orderNo: r.orderNo, amount: r.copiedToSite, materials: r.copied })),
          warnings,
        },
      });
    };

    if (orderIds.length === 0) return await run(null);
    try {
      return await withOrderLocks(orderIds, (token) => run(token));
    } catch (lockError) {
      if (lockError instanceof OrderBusyError) {
        return NextResponse.json({ success: false, error: lockError.message }, { status: 409 });
      }
      throw lockError;
    }
  } catch (error: any) {
    console.error("❌ ERROR RECORDING PAYMENT:", error?.message, error?.stack);
    return NextResponse.json(
      {
        success: false,
        error: error?.message || "Failed to record payment",
      },
      { status: 500 }
    );
  }
};

/** The request's lock expired and someone else saved meanwhile: nothing of this payment is kept */
class LockLostError extends Error {
  constructor() {
    super("This payment took too long and wasn't saved. Check the due and try again.");
    this.name = "LockLostError";
  }
}

const dropPending = async (shares: { orderId: string }[], paymentId: string) => {
  if (shares.length === 0) return;
  await MaterialOrder.updateMany(
    { _id: { $in: shares.map((s) => new Types.ObjectId(s.orderId)) } },
    { $pull: { "payment.pending": { id: paymentId } } }
  );
};

const shopNameOf = async (orderId: string): Promise<string> => {
  const order = (await MaterialOrder.findById(orderId).select("vendorId").lean()) as { vendorId?: unknown } | null;
  const { Vendor } = await import("@/lib/models/Xsite/Vendor");
  const vendor = order ? ((await Vendor.findById(order.vendorId).select("shopName").lean()) as { shopName?: string } | null) : null;
  return vendor?.shopName || "the shop";
};

// A request sent twice (same requestId) is done once; the second answer repeats the first (plan step 9)
export const POST = withRequestId("material/payment", postMaterialPayment);
