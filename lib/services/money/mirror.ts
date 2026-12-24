// The mirror (plan step 10). The old routes keep saving stock, `amountPaid`,
// `paymentStatus` and `totalPaid` exactly as before (old apps depend on them).
// After each old write succeeds, the functions here copy the money into Bill and
// PayeePayment through the money service, so everything the app saves appears in
// the new collections.
//
// Rules:
//  - A mirror function never throws: the old write already succeeded and its
//    answer must not change. A failure is logged (`Money mirror failed`); the
//    move-old-data script (Step 11) and the nightly check put it right. Same
//    `sourceKey`s and `requestId`s are used there, so nothing is counted twice.
//  - Only the guards (`billPaymentBlock`) can refuse, before the old write.
//  - A mirrored payment writes no partner account line: the old route already did.
//  - A payment is mirrored only as far as bills exist for it. Stock bought before
//    this version has no bill until Step 11, so such a payment is not mirrored.
import { Types } from "mongoose";
import connect from "@/lib/db";
import { Bill, type IBill, type IBillItem } from "@/lib/models/Xsite/Bill";
import { Payee, nameKeyOf, type IPayee, type PayeeType } from "@/lib/models/Xsite/Payee";
import { PayeePayment, type PaymentMethod } from "@/lib/models/Xsite/PayeePayment";
import { Projects } from "@/lib/models/Project";
import * as staffModels from "@/lib/models/users/Staff";
import { logger } from "@/lib/utils/logger";
import type { Model } from "mongoose";
import { createBill, recordPayment, reversePayment, voidBill, type MoneyActor } from "./index";

const { Staff } = staffModels as unknown as { Staff: Model<{ firstName?: string; lastName?: string }> };

export const NO_VENDOR = "Vendor not recorded";

type Id = string | Types.ObjectId;
type Doc<T> = T & { _id: Types.ObjectId };

const paise = (rupees: unknown): number => Math.round((Number(rupees) || 0) * 100);
const isId = (v: unknown): v is Id => Types.ObjectId.isValid(String(v ?? ""));
const oid = (v: Id) => new Types.ObjectId(String(v));

/** The old route has already checked who may do this; the money service sees an admin */
export const systemActor = (userId: unknown, clientId: Id): MoneyActor => ({
  id: isId(userId) ? String(userId) : String(clientId),
  role: "admin",
});

async function safely<T>(what: string, fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (error) {
    logger.error(`Money mirror failed: ${what}`, { error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

const norm = (v: unknown) => String(v ?? "").trim().toLowerCase();
/** name + unit + specs, the same rule as the purchases list */
export const materialKeyOf = (name: unknown, unit: unknown, specs: unknown): string => {
  const o = specs && typeof specs === "object" ? (specs as Record<string, unknown>) : {};
  return `${norm(name)}|${norm(unit)}|${JSON.stringify(Object.keys(o).sort().map((k) => [norm(k), norm(o[k])]))}`;
};

// ─── Payees ─────────────────────────────────────────────────────────────────

const isDuplicateKey = (error: unknown) => (error as { code?: number } | null)?.code === 11000;

/** A vendor or contractor of the company, made from a typed name the first time it is seen */
export async function ensurePayee(
  clientId: Id,
  type: PayeeType,
  name: string,
  link: { vendorId?: Id; staffId?: Id } = {}
): Promise<Types.ObjectId> {
  await connect();
  const cid = oid(clientId);
  const follow = async (p: Doc<IPayee>): Promise<Types.ObjectId> => {
    let current = p;
    for (let i = 0; i < 5 && current.mergedInto; i++) {
      const next = (await Payee.findById(current.mergedInto).lean()) as Doc<IPayee> | null;
      if (!next) break;
      current = next;
    }
    return current._id;
  };
  const linked = link.staffId ? { staffId: oid(link.staffId) } : link.vendorId ? { vendorId: oid(link.vendorId) } : null;
  if (linked) {
    const byLink = (await Payee.findOne({ clientId: cid, type, ...linked }).lean()) as Doc<IPayee> | null;
    if (byLink) return follow(byLink);
  }
  const cleanName = name.trim().replace(/\s+/g, " ") || NO_VENDOR;
  const byName = (await Payee.findOne({ clientId: cid, type, nameKey: nameKeyOf(cleanName) }).lean()) as Doc<IPayee> | null;
  if (byName) {
    if (linked && !(byName.vendorId || byName.staffId)) await Payee.updateOne({ _id: byName._id }, { $set: linked });
    return follow(byName);
  }
  const make = (n: string) => Payee.create({ clientId: cid, type, name: n, ...(linked ?? {}) });
  try {
    return (await make(cleanName))._id;
  } catch (error) {
    if (!isDuplicateKey(error)) throw error;
    const again = (await Payee.findOne({ clientId: cid, type, nameKey: nameKeyOf(cleanName) }).lean()) as Doc<IPayee> | null;
    if (again && (!linked || !(again.vendorId || again.staffId))) return follow(again);
    // Two different people with one name: the second gets a mark so both exist
    return (await make(`${cleanName} (${String(link.staffId ?? link.vendorId ?? "").slice(-4)})`))._id;
  }
}

// ─── Purchases: Add material, Add stock, Excel import ───────────────────────

export interface PurchaseLine {
  batchId: Id;
  name: string;
  unit: string;
  specs?: unknown;
  qty: number;
  /** rupees per unit */
  rate: number;
  /** rupees: this purchase's cost */
  amount: number;
  vendorName?: string;
  /** rupees paid with this purchase */
  paid?: number;
}

/**
 * One bill for each material line of a purchase (so a payment, an edit or a
 * delete of one material never touches another's bill), and one payment for each
 * bill that was paid at the purchase. `sourceKey` makes it safe to run twice.
 */
export async function mirrorPurchase(input: {
  clientId: Id;
  projectId: Id;
  /** The activity-log entry of this purchase, or any id that is the same on a re-run */
  anchorId: Id | string;
  lines: PurchaseLine[];
  billDate?: Date;
  photos?: string[];
  userId?: unknown;
}): Promise<{ bills: number } | null> {
  return safely("purchase", async () => {
    await connect();
    const actor = systemActor(input.userId, input.clientId);
    let bills = 0;
    for (const l of input.lines) {
      const amount = paise(l.amount);
      if (amount <= 0) continue;
      const payeeId = await ensurePayee(input.clientId, "vendor", l.vendorName?.trim() || NO_VENDOR);
      const sourceKey = `purchase:${String(input.anchorId)}:${String(l.batchId)}`;
      const { bill } = await createBill({
        clientId: input.clientId,
        projectId: input.projectId,
        payeeId,
        kind: "material",
        total: amount,
        items: [
          {
            name: l.name,
            unit: l.unit,
            specs: (l.specs && typeof l.specs === "object" ? Object.fromEntries(Object.entries(l.specs).map(([k, v]) => [k, String(v)])) : undefined) as never,
            materialKey: materialKeyOf(l.name, l.unit, l.specs),
            qty: l.qty,
            rate: paise(l.rate),
            amount,
            batchId: oid(l.batchId),
          },
        ],
        billDate: input.billDate,
        photos: input.photos,
        sourceKey,
        actor,
      });
      bills++;
      const paid = Math.min(amount, paise(l.paid));
      if (paid > 0) {
        await recordPayment({
          clientId: input.clientId,
          payeeId,
          amount: paid,
          method: "other",
          allocations: [{ billId: bill._id, amount: paid }],
          requestId: `${sourceKey}:pay`,
          mirror: true,
          actor,
        });
      }
    }
    return { bills };
  });
}

// ─── Payments: material payment, shop payment ───────────────────────────────

/**
 * A payment the old route saved. It is put against the open bills of those
 * batches, or of that order, oldest first, each up to its due; one payment for
 * each vendor. Whatever no bill covers (stock bought before bills existed) is
 * left for Step 11.
 */
export async function mirrorPayment(input: {
  clientId: Id;
  batchIds?: Id[];
  orderId?: Id;
  /** rupees */
  amount?: number;
  /** paise (used instead of `amount` when given) */
  amountPaise?: number;
  method?: PaymentMethod;
  note?: string;
  reference?: string;
  date?: Date;
  userId?: unknown;
  requestId?: string;
}): Promise<{ mirrored: number; unmirrored: number } | null> {
  return safely("payment", async () => {
    await connect();
    const clientId = oid(input.clientId);
    const actor = systemActor(input.userId, clientId);
    const total = input.amountPaise ?? paise(input.amount);
    if (total <= 0) return { mirrored: 0, unmirrored: 0 };
    const or: Record<string, unknown>[] = [];
    if (input.batchIds?.length) or.push({ "items.batchId": { $in: input.batchIds.filter(isId).map(oid) } });
    if (input.orderId && isId(input.orderId)) or.push({ orderId: oid(input.orderId) });
    if (or.length === 0) return { mirrored: 0, unmirrored: total };

    const bills = (await Bill.find({ clientId, status: "open", $or: or }).sort({ billDate: 1, _id: 1 }).lean()) as unknown as Array<Doc<IBill>>;
    let left = total;
    const byPayee = new Map<string, Array<{ billId: Types.ObjectId; amount: number }>>();
    for (const b of bills) {
      if (left <= 0) break;
      const due = b.total - b.discount - b.held - b.paid;
      const part = Math.min(left, due);
      if (part <= 0) continue;
      const key = String(b.payeeId);
      byPayee.set(key, [...(byPayee.get(key) ?? []), { billId: b._id, amount: part }]);
      left -= part;
    }
    let mirrored = 0;
    for (const [payeeId, allocations] of byPayee) {
      const amount = allocations.reduce((s, a) => s + a.amount, 0);
      await recordPayment({
        clientId,
        payeeId,
        amount,
        method: input.method ?? "other",
        date: input.date,
        note: input.note,
        reference: input.reference,
        allocations,
        requestId: input.requestId ? `${input.requestId}:${payeeId}` : undefined,
        mirror: true,
        actor,
      });
      mirrored += amount;
    }
    if (left > 0) {
      logger.warn("Money mirror: part of a payment has no bill yet (stock bought before bills; Step 11 moves it)", {
        clientId: String(clientId),
        paise: left,
      });
    }
    return { mirrored, unmirrored: left };
  });
}

// ─── Shop order receipt ─────────────────────────────────────────────────────

/**
 * The bill for what arrived of a shop order, with GST. The first receipt also
 * carries the delivery charge; the last one takes what is left of the order
 * total, so the bills add up to it exactly. Money paid at the receipt is the
 * payment on that bill.
 */
export async function mirrorOrderReceipt(input: {
  clientId: Id;
  projectId: Id;
  orderId: Id;
  vendorId: Id;
  shopName: string;
  /** paise */
  orderGrand: number;
  deliveryCharge: number;
  firstReceipt: boolean;
  lastReceipt: boolean;
  /** paise, with GST, for each line that arrived */
  lines: Array<{ batchId: Id; name: string; unit: string; specs?: unknown; qty: number; ratePaise: number; amountPaise: number }>;
  /** paise paid at the receipt, including the delivery charge when paid in full on the first receipt */
  paidNow: number;
  billDate?: Date;
  photos?: string[];
  userId?: unknown;
}): Promise<{ billId: string } | null> {
  return safely("order receipt", async () => {
    await connect();
    const clientId = oid(input.clientId);
    const actor = systemActor(input.userId, clientId);
    const payeeId = await ensurePayee(clientId, "vendor", input.shopName, { vendorId: input.vendorId });
    const earlier = (await Bill.find({ clientId, orderId: oid(input.orderId), kind: "shop_order", status: { $ne: "void" } }).select("total").lean()) as Array<{ total: number }>;
    const receiptNo = earlier.length + 1;
    const goods = input.lines.reduce((s, l) => s + l.amountPaise, 0);
    let total = goods + (input.firstReceipt ? input.deliveryCharge : 0);
    if (input.lastReceipt) total = input.orderGrand - earlier.reduce((s, b) => s + b.total, 0);
    if (total <= 0) return null;
    const items: IBillItem[] = input.lines.map((l) => ({
      name: l.name,
      unit: l.unit,
      materialKey: materialKeyOf(l.name, l.unit, l.specs),
      qty: l.qty,
      rate: l.ratePaise,
      amount: l.amountPaise,
      batchId: oid(l.batchId),
    }));
    // The delivery charge and any rounding the last receipt takes up are items too, so the items add up to the total
    const rest = total - goods;
    if (rest > 0) items.push({ name: input.firstReceipt ? "Delivery and adjustments" : "Adjustments", amount: rest });
    if (rest < 0) {
      // Rounding took the last receipt below its goods: one line for the total
      items.length = 0;
      items.push({ name: `Order receipt ${receiptNo}`, amount: total });
    }
    const sourceKey = `order:${String(input.orderId)}:receipt:${receiptNo}`;
    const { bill } = await createBill({
      clientId,
      projectId: input.projectId,
      payeeId,
      kind: "shop_order",
      orderId: input.orderId,
      total,
      items,
      billDate: input.billDate,
      photos: input.photos,
      sourceKey,
      actor,
    });
    const paid = Math.min(total, input.paidNow);
    if (paid > 0) {
      await recordPayment({
        clientId,
        payeeId,
        amount: paid,
        method: "other",
        allocations: [{ billId: bill._id, amount: paid }],
        requestId: `${sourceKey}:pay`,
        mirror: true,
        actor,
      });
    }
    return { billId: String(bill._id) };
  });
}

// ─── Edit and delete of a purchase ──────────────────────────────────────────

const billsOfBatch = async (clientId: Id, batchId: Id) =>
  (await Bill.find({ clientId: oid(clientId), "items.batchId": oid(batchId), status: { $ne: "void" } }).lean()) as unknown as Array<Doc<IBill>>;

/**
 * Why a purchase can't be edited or deleted: money has been paid on its bill,
 * and a payment is never changed, so it is reversed first. Null when allowed.
 */
export async function billPaymentBlock(clientId: Id, batchId: Id, action: "edit" | "delete"): Promise<string | null> {
  await connect();
  const bills = await billsOfBatch(clientId, batchId);
  if (!bills.some((b) => b.paid > 0)) return null;
  return action === "edit"
    ? "A payment was recorded on this purchase. Reverse the payment first, then edit the purchase."
    : "A payment was recorded on this purchase. Reverse the payment first, then delete the purchase.";
}

/** After a purchase was deleted: its unpaid bills are cancelled, with the reason */
export async function mirrorBatchDeleted(clientId: Id, batchId: Id, userId?: unknown) {
  return safely("purchase delete", async () => {
    const actor = systemActor(userId, clientId);
    for (const b of await billsOfBatch(clientId, batchId)) {
      const onlyThisBatch = (b.items ?? []).every((i) => !i.batchId || String(i.batchId) === String(batchId));
      if (!onlyThisBatch) {
        // A bill covering other stock too keeps those items: it is cancelled and the rest billed again
        const keep = b.items.filter((i) => !i.batchId || String(i.batchId) !== String(batchId));
        await voidBill({ clientId, billId: b._id, reason: "Purchase deleted", actor });
        const total = keep.reduce((s, i) => s + i.amount, 0);
        if (total > 0) {
          await createBill({
            clientId,
            projectId: b.projectId,
            payeeId: b.payeeId,
            kind: b.kind,
            total,
            items: keep,
            billDate: b.billDate,
            sourceKey: `${b.sourceKey ?? `bill:${String(b._id)}`}:without:${String(batchId)}`,
            actor,
          });
        }
      } else {
        await voidBill({ clientId, billId: b._id, reason: "Purchase deleted", actor });
      }
    }
  });
}

/**
 * After a purchase was edited (quantity, price or vendor), with nothing paid on
 * it: its bills are cancelled and one bill for the new total is made.
 */
export async function mirrorBatchEdited(input: {
  clientId: Id;
  projectId: Id;
  batch: { _id: Id; name: string; unit: string; specs?: unknown; qnt: number; perUnitCost: number; totalCost: number; contractor_name?: string };
  userId?: unknown;
}) {
  return safely("purchase edit", async () => {
    await connect();
    const { clientId, batch } = input;
    const actor = systemActor(input.userId, clientId);
    const old = await billsOfBatch(clientId, batch._id);
    for (const b of old) await voidBill({ clientId, billId: b._id, reason: "Purchase edited", actor });
    const total = paise(batch.totalCost);
    if (total <= 0) return;
    const payeeId = await ensurePayee(clientId, "vendor", batch.contractor_name ?? NO_VENDOR);
    const version = (await Bill.countDocuments({ clientId: oid(clientId), "items.batchId": oid(batch._id) })) + 1;
    await createBill({
      clientId,
      projectId: input.projectId,
      payeeId,
      kind: old[0]?.kind ?? "material",
      total,
      items: [
        {
          name: batch.name,
          unit: batch.unit,
          materialKey: materialKeyOf(batch.name, batch.unit, batch.specs),
          qty: batch.qnt,
          rate: paise(batch.perUnitCost),
          amount: total,
          batchId: oid(batch._id),
        },
      ],
      billDate: old[0]?.billDate,
      sourceKey: `edit:${String(batch._id)}:${version}`,
      actor,
    });
  });
}

// ─── Excel import and its undo ──────────────────────────────────────────────

export async function mirrorImport(input: {
  clientId: Id;
  projectId: Id;
  importId: Id;
  lines: PurchaseLine[];
  userId?: unknown;
}) {
  return mirrorPurchase({ ...input, anchorId: `import:${String(input.importId)}`, billDate: new Date() });
}

/** Undo of an import: the payments made with it are reversed, then its bills cancelled */
export async function mirrorImportUndone(clientId: Id, importId: Id, userId?: unknown) {
  return safely("import undo", async () => {
    await connect();
    const actor = systemActor(userId, clientId);
    const prefix = `purchase:import:${String(importId)}:`; // one bill for each imported batch
    const bills = (await Bill.find({ clientId: oid(clientId), sourceKey: { $regex: `^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}` } }).lean()) as unknown as Array<Doc<IBill>>;
    for (const b of bills) {
      const pay = (await PayeePayment.findOne({ clientId: oid(clientId), requestId: `${b.sourceKey}:pay`, reversesId: null, reversedBy: null }).lean()) as Doc<{ _id: Types.ObjectId }> | null;
      if (pay) await reversePayment({ clientId, paymentId: pay._id, reason: "Excel import undone", actor });
      await voidBill({ clientId, billId: b._id, reason: "Excel import undone", actor });
    }
  });
}

// ─── Contractor payments ────────────────────────────────────────────────────

const clientOfProject = async (projectId: Id): Promise<Types.ObjectId | null> => {
  const project = (await Projects.findById(projectId).select("clientId").lean()) as { clientId?: Types.ObjectId } | null;
  return project?.clientId ?? null;
};

/**
 * A payment on a contract. Contracts have no bills yet (Step 16), so it is kept
 * as money paid ahead on that site; Step 11 puts it against the contract's work.
 * The company comes from the project (a contract has no clientId).
 */
export async function mirrorContractorPayment(input: {
  projectId: Id;
  staffId: Id;
  contractId: Id;
  paymentId: Id;
  /** rupees */
  amount: number;
  date?: Date;
  note?: string;
  /** Marked as an advance: it pays no bill now (contractWork.ts, settleAdvance) */
  advance?: boolean;
  userId?: unknown;
}) {
  return safely("contractor payment", async () => {
    await connect();
    const clientId = await clientOfProject(input.projectId);
    if (!clientId) throw new Error("Project not found for the contract");
    const staff = (await Staff.findById(input.staffId).select("firstName lastName").lean()) as { firstName?: string; lastName?: string } | null;
    const name = `${staff?.firstName ?? ""} ${staff?.lastName ?? ""}`.trim() || "Contractor";
    const actor = systemActor(input.userId, clientId);
    const payeeId = await ensurePayee(clientId, "contractor", name, { staffId: input.staffId });
    await recordPayment({
      clientId,
      payeeId,
      amount: paise(input.amount),
      method: "other",
      date: input.date,
      note: input.note,
      // Approved work bills on this site are paid first, oldest first; what is left is kept ahead (Step 16)
      projectIds: [input.projectId],
      skipBills: input.advance,
      asAdvance: true,
      advanceProjectId: input.projectId,
      requestId: `contractor:${String(input.contractId)}:${String(input.paymentId)}`,
      mirror: true,
      actor,
    });
  });
}

/** A contract was deleted: its payments are reversed */
export async function mirrorContractDeleted(projectId: Id, contractId: Id, userId?: unknown) {
  return safely("contract delete", async () => {
    await connect();
    const clientId = await clientOfProject(projectId);
    if (!clientId) return;
    const actor = systemActor(userId, clientId);
    const payments = (await PayeePayment.find({
      clientId,
      requestId: { $regex: `^contractor:${String(contractId)}:` },
      reversesId: null,
      reversedBy: null,
    }).lean()) as unknown as Array<Doc<{ _id: Types.ObjectId }>>;
    for (const p of payments) await reversePayment({ clientId, paymentId: p._id, reason: "Contract deleted", actor });
  });
}
