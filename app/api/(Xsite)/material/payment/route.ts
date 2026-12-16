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
import { syncOrderPaymentsFromSite } from "@/lib/services/vendorPayments";
import { accountName } from "@/lib/services/orderService";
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

// POST /api/material/payment
// Records a vendor payment against one or more material batches (variants of a
// grouped material card). The incoming amount is distributed across the batches
// that still have an outstanding balance, and each batch's paymentStatus is
// recomputed against its own totalCost.
//
// body: { projectId, clientId, materialIds: string[], amountPaid: number, paidBy? }
// paidBy — who paid, when the project has a partnership (see partnershipService)
export const POST = async (request: NextRequest) => {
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

    // ── Read, work out each batch's share, and write it only if nothing ───
    // changed in between (another payment, a purchase merged in, an edit).
    // On a change, read again and retry; after 3 tries answer 409.
    type Attempt =
      | { kind: "notFound" }
      | { kind: "noTargets" }
      | { kind: "alreadyPaid" }
      | {
          kind: "saved";
          project: StoredProject;
          targets: StoredBatch[];
          appliedAmount: number;
          batchUpdates: { id: string; amountPaid: number; paymentStatus: PaymentStatus }[];
          ledgerLines: LedgerPaymentLine[];
        };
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
          unchanged.push({ MaterialAvailable: { $elemMatch: unchangedSince(m, ["amountPaid", "paymentStatus", "totalCost", "billAmount"]) } });
          remainingToApply -= applyHere;
        }

        // Update only the affected batches instead of project.save(): a full
        // save rewrites the whole document from what was read, and re-validates
        // every embedded document (legacy ones can fail and block the payment).
        const setOps: Record<string, unknown> = {};
        const arrayFilters: Record<string, unknown>[] = [];
        batchUpdates.forEach((u, i) => {
          setOps[`MaterialAvailable.$[b${i}].amountPaid`] = u.amountPaid;
          setOps[`MaterialAvailable.$[b${i}].paymentStatus`] = u.paymentStatus;
          arrayFilters.push({ [`b${i}._id`]: new Types.ObjectId(u.id) });
        });
        const written = await Projects.updateOne(
          { _id: project._id, $and: unchanged },
          { $set: setOps },
          { arrayFilters }
        );
        if (written.matchedCount === 0) return "conflict";

        for (const u of batchUpdates) {
          const t = targets.find((m) => String(m._id) === u.id);
          if (!t) continue;
          t.amountPaid = u.amountPaid;
          t.paymentStatus = u.paymentStatus;
        }
        return { kind: "saved", project, targets, appliedAmount, batchUpdates, ledgerLines };
      });
    } catch (error) {
      if (error instanceof ConflictError) {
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
      return NextResponse.json(
        { success: false, error: "This material is already fully paid" },
        { status: 400 }
      );
    }
    const { project, targets, appliedAmount, batchUpdates, ledgerLines } = outcome;

    // The ledger and everything below run once, after the payment was saved,
    // so a retry above never records anything twice.
    let partnershipLedger: LedgerResult = { status: "skipped", count: 0 };
    if (batchUpdates.length > 0) {
      partnershipLedger = await recordAttributedPayments(
        attribution.value,
        ledgerLines,
        resolveActor(request, body)
      );

      // Batches that came from a shop order: the order (what the shop sees in its
      // Customers tab) gets the payment too, and the shop is told. A payment made
      // from the shop's account page already updated its order, so this adds nothing.
      try {
        await syncOrderPaymentsFromSite(
          { clientId: String(clientId), projectId: String(projectId), batchIds: batchUpdates.map((u) => u.id) },
          session.kind === "user"
            ? { byUserId: session.loginUserId, byName: await accountName(session), notify: true }
            : { byName: "Builder", notify: true }
        );
      } catch (orderSyncError) {
        console.error("⚠️ Shop order payment sync failed (non-fatal):", orderSyncError);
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
      message: `Recorded payment of ₹${appliedAmount.toLocaleString("en-IN")}`,
      data: {
        appliedAmount,
        amountPaid: totalPaid,
        totalCost,
        amountRemaining,
        paymentStatus,
        partnershipLedger,
      },
    });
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
