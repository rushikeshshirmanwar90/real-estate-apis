import { projectAccessError, scopeAccessError } from "@/lib/auth/session";
import connect from "@/lib/db";
import { Projects } from "@/lib/models/Project";
import { NextRequest, NextResponse } from "next/server";
import { Types } from "mongoose";
import { checkValidClient, authStatus, type Session } from "@/lib/auth";
import { withOptionalTransaction } from "@/lib/utils/transaction-helper";
import { invalidateCachePattern, safeRedisDelCache } from "@/lib/utils/redis-helpers";
import {
  BATCH_STATE_FIELDS,
  ConflictError,
  hasMovedStock,
  isMovedIn,
  isUsedUp,
  isWriteConflict,
  retryOnConflict,
  unchangedSince,
  vendorKey,
} from "@/lib/services/materialStock";

type Specs = Record<string, unknown>;

type MaterialSubdoc = {
  _id?: Types.ObjectId | string;
  name: string;
  unit: string;
  specs?: Specs;
  qnt: number;
  perUnitCost: number;
  totalCost: number;
};

type TransferAttempt =
  | { kind: "answer"; response: NextResponse }
  | { kind: "moved"; fromName: string; toName: string; perUnitCost: number; transferCost: number };

const refuse = (message: string, status: number): TransferAttempt => ({
  kind: "answer",
  response: NextResponse.json({ success: false, message }, { status }),
});

/** The new site's batch changed between the read and the write */
class TargetChanged extends Error {}

// POST: Transfer material from one project to another
export const POST = async (req: NextRequest | Request) => {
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
    
    const body = await req.json();
    const {
      fromProjectId,
      toProjectId,
      materialName,
      unit,
      variantId,
      quantity,
      specs = {},
      clientId
    } = body;
    const denied = (await scopeAccessError(session, { clientId, projectId: fromProjectId })) ?? (await projectAccessError(session, toProjectId));
    if (denied) return denied;

    console.log('\n========================================');
    console.log('MATERIAL TRANSFER REQUEST');
    console.log('========================================');
    console.log('From Project:', fromProjectId);
    console.log('To Project:', toProjectId);
    console.log('Material:', materialName);
    console.log('Unit:', unit);
    console.log('Variant ID:', variantId);
    console.log('Quantity:', quantity);
    console.log('Specs:', specs);
    console.log('Client ID:', clientId);
    console.log('========================================\n');

    // Validation
    if (!fromProjectId || !toProjectId || !materialName || !unit || !variantId || !quantity || !clientId) {
      return NextResponse.json(
        {
          success: false,
          message: "All fields are required: fromProjectId, toProjectId, materialName, unit, variantId, quantity, clientId",
        },
        { status: 400 }
      );
    }

    if (fromProjectId === toProjectId) {
      return NextResponse.json(
        {
          success: false,
          message: "Cannot transfer material to the same project",
        },
        { status: 400 }
      );
    }

    if (quantity <= 0) {
      return NextResponse.json(
        {
          success: false,
          message: "Quantity must be greater than 0",
        },
        { status: 400 }
      );
    }

    // ── Move the stock ────────────────────────────────────────────────────
    // The old site keeps the vendor's bill and payments: its quantity and cost
    // go down as today, and the original bill is saved once in billAmount
    // (rule A). The new site gets the stock and its cost, with billAmount 0
    // (rule C). Both writes run in one transaction where the database supports
    // it; without one, the old site is put back if the new site fails (rule H).
    // Each write checks the batch still has the values read (rule G).
    const qty = Number(quantity);
    let outcome: TransferAttempt;
    try {
      outcome = await retryOnConflict<TransferAttempt>(async () => {
        const [fromProject, toProject] = (await Promise.all([
          Projects.findOne({ _id: new Types.ObjectId(fromProjectId), clientId: new Types.ObjectId(clientId) }).lean(),
          Projects.findOne({ _id: new Types.ObjectId(toProjectId), clientId: new Types.ObjectId(clientId) }).lean(),
        ])) as any[];

        if (!fromProject) return refuse("Source project not found", 404);
        if (!toProject) return refuse("Target project not found", 404);

        // Find the material variant in the source project
        const sourceIndex = (fromProject.MaterialAvailable || []).findIndex((m: any) => String(m._id) === String(variantId));
        if (sourceIndex < 0) return refuse("Material variant not found in source project", 404);
        const source = fromProject.MaterialAvailable[sourceIndex];

        // Check if enough quantity is available
        if (!(Number(source.qnt) >= qty)) {
          return refuse(`Insufficient quantity. Available: ${source.qnt} ${unit}, Requested: ${qty} ${unit}`, 400);
        }

        // Calculate costs
        const perUnitCost = Number(source.perUnitCost) || 0;
        const transferCost = perUnitCost * qty;
        console.log('💰 Transfer:', { perUnitCost, qty, transferCost });

        // ── 1. Old site ──
        const firstMoveOut = !hasMovedStock(source);
        const oldTotalCost = Number(source.totalCost) || 0;
        const newTotalCost = Math.max(0, oldTotalCost - transferCost);
        // A batch moved out entirely is kept at 0 when it has a payment status
        // (its due and payments stay readable, rule E); an untracked one is removed.
        const removeBatch = Number(source.qnt) - qty <= 0 && source.paymentStatus == null;
        const sourceFilter = {
          _id: fromProject._id,
          MaterialAvailable: { $elemMatch: unchangedSince(source, BATCH_STATE_FIELDS) },
        };
        const sourceUpdate = removeBatch
          ? { $pull: { MaterialAvailable: { _id: source._id } }, $inc: { spent: -transferCost } }
          : {
              $set: {
                "MaterialAvailable.$[b].qnt": Number(source.qnt) - qty,
                "MaterialAvailable.$[b].totalCost": newTotalCost,
                // The original bill, saved once: the vendor is still owed all of it here
                ...(firstMoveOut ? { "MaterialAvailable.$[b].billAmount": oldTotalCost } : {}),
              },
              $inc: { spent: -transferCost },
            };
        // Puts the old site back exactly, for a database without transactions
        const undoSource = async () => {
          if (removeBatch) {
            await Projects.collection.updateOne(
              { _id: fromProject._id },
              { $push: { MaterialAvailable: { $each: [source], $position: sourceIndex } } as any, $inc: { spent: transferCost } }
            );
          } else {
            await Projects.collection.updateOne(
              { _id: fromProject._id },
              {
                $inc: { "MaterialAvailable.$[b].qnt": qty, "MaterialAvailable.$[b].totalCost": oldTotalCost - newTotalCost, spent: transferCost },
                // The batch's own updatedAt goes back too, so it reads as never changed
                ...(source.updatedAt ? { $set: { "MaterialAvailable.$[b].updatedAt": source.updatedAt } } : {}),
                ...(firstMoveOut || !source.updatedAt
                  ? {
                      $unset: {
                        ...(firstMoveOut ? { "MaterialAvailable.$[b].billAmount": "" } : {}),
                        ...(!source.updatedAt ? { "MaterialAvailable.$[b].updatedAt": "" } : {}),
                      },
                    }
                  : {}),
              },
              { arrayFilters: [{ "b._id": source._id }] }
            );
          }
        };

        // ── 2. New site ──
        // Merges only with stock that also arrived by transfer, from the same
        // vendor at the same price, that still has stock (rules C and 4)
        const sameMovedInStock = (toProject.MaterialAvailable || []).find(
          (m: any) =>
            isMovedIn(m) &&
            !isUsedUp(m) &&
            m.name === materialName &&
            m.unit === unit &&
            JSON.stringify(m.specs || {}) === JSON.stringify(specs) &&
            Number(m.perUnitCost || 0) === perUnitCost &&
            vendorKey(m.contractor_name) === vendorKey(source.contractor_name)
        );

        try {
          return await withOptionalTransaction(async (session) => {
            const takenOut = await Projects.updateOne(sourceFilter, sourceUpdate, {
              ...(removeBatch ? {} : { arrayFilters: [{ "b._id": source._id }] }),
              ...(session ? { session } : {}),
            });
            if (takenOut.matchedCount === 0) return "conflict";

            try {
              if (sameMovedInStock) {
                const added = await Projects.updateOne(
                  { _id: toProject._id, MaterialAvailable: { $elemMatch: unchangedSince(sameMovedInStock, BATCH_STATE_FIELDS) } },
                  {
                    $inc: {
                      "MaterialAvailable.$[b].qnt": qty,
                      "MaterialAvailable.$[b].totalCost": transferCost,
                      spent: transferCost,
                    },
                  },
                  { arrayFilters: [{ "b._id": sameMovedInStock._id }], ...(session ? { session } : {}) }
                );
                if (added.matchedCount === 0) throw new TargetChanged();
                console.log('  ✅ Merged with stock moved in earlier from the same vendor at the same price');
              } else {
                const arrived = {
                  _id: new Types.ObjectId(),
                  name: materialName,
                  unit,
                  specs: specs || {},
                  qnt: qty,
                  perUnitCost,
                  totalCost: transferCost,
                  // Nothing is owed for this stock here: its bill stays at the old site
                  billAmount: 0,
                  ...(source.contractor_name ? { contractor_name: source.contractor_name } : {}),
                };
                await Projects.updateOne(
                  { _id: toProject._id },
                  { $push: { MaterialAvailable: arrived }, $inc: { spent: transferCost } },
                  session ? { session } : {}
                );
                console.log('  - Adding as new material to target project');
              }
            } catch (targetError) {
              // With a transaction, throwing undoes the old site's change. Without
              // one, put the old site back before reporting the error.
              if (!session) await undoSource();
              throw targetError;
            }

            return {
              kind: "moved",
              fromName: fromProject.name || fromProjectId,
              toName: toProject.name || toProjectId,
              perUnitCost,
              transferCost,
            } as TransferAttempt;
          });
        } catch (error) {
          // The new site's batch changed meanwhile, or the transaction hit a
          // write conflict: nothing was kept, so read again and retry
          if (error instanceof TargetChanged || isWriteConflict(error)) return "conflict";
          throw error;
        }
      });
    } catch (error) {
      if (error instanceof ConflictError) {
        return NextResponse.json({ success: false, message: error.message }, { status: 409 });
      }
      throw error;
    }

    if (outcome.kind === "answer") return outcome.response;

    // Both sites' material lists and project answers changed
    try {
      for (const id of [fromProjectId, toProjectId]) {
        await invalidateCachePattern(`material:${id}:*`);
        await safeRedisDelCache(`project:${id}`);
      }
      await invalidateCachePattern(`projects:*`);
    } catch (cacheError) {
      console.error('⚠️ Cache invalidation after transfer failed (non-critical):', cacheError);
    }

    console.log('✅ Material transfer completed successfully');

    return NextResponse.json(
      {
        success: true,
        message: `Successfully transferred ${qty} ${unit} of ${materialName} from ${outcome.fromName || 'source project'} to ${outcome.toName || 'target project'}`,
        transfer: {
          fromProject: outcome.fromName,
          toProject: outcome.toName,
          material: materialName,
          quantity: qty,
          unit,
          transferCost: outcome.transferCost,
          perUnitCost: outcome.perUnitCost,
        },
      },
      { status: 200 }
    );
  } catch (error: unknown) {
    console.error('❌ Material Transfer Error:', error);

    return NextResponse.json(
      {
        success: false,
        message: "Unable to transfer material",
        error: error instanceof Error ? error.message : String(error),
      },
      { status: 500 }
    );
  }
};
