// The money service (plan step 9), on the local test replica set.
jest.mock("@/lib/db", () => ({ __esModule: true, default: async () => undefined }));

import mongoose, { Types } from "mongoose";
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import { Bill } from "@/lib/models/Xsite/Bill";
import { Payee } from "@/lib/models/Xsite/Payee";
import { PayeePayment } from "@/lib/models/Xsite/PayeePayment";
import { Partnership } from "@/lib/models/Xsite/Partnership";
import { PartnershipTransaction } from "@/lib/models/Xsite/PartnershipTransaction";
import { PaymentCommitment } from "@/lib/models/Xsite/PaymentCommitment";
import {
  addDiscount,
  balances,
  createBill,
  MoneyError,
  recordPayment,
  reversePayment,
  useAdvance,
  voidBill,
  type MoneyActor,
} from "./index";
import { findBillMismatches } from "./check";

const id = () => new Types.ObjectId();
const clientId = id();
const siteA = id();
const siteB = id();
const owner: MoneyActor = { id: String(id()), role: "owner" };
const admin: MoneyActor = { id: String(id()), role: "admin" };
const staff: MoneyActor = { id: String(id()), role: "staff" };
const partnerOn = (site: Types.ObjectId): MoneyActor => ({ id: String(id()), role: "partner", siteIds: [String(site)] });

let payee: { _id: Types.ObjectId };
let seq = 0;

beforeAll(async () => {
  await startTestDatabase();
  await Promise.all([Payee, Bill, PayeePayment, PartnershipTransaction, PaymentCommitment, Partnership].map((m) => m.syncIndexes()));
}, 120000);
afterAll(stopTestDatabase);
beforeEach(async () => {
  await clearTestDatabase();
  payee = await Payee.create({ clientId, type: "vendor", name: `Shree Traders ${++seq}` });
});

const bill = (total: number, extra: Record<string, unknown> = {}, projectId = siteA) =>
  createBill({ clientId, projectId, payeeId: payee._id, kind: "material", total, billDate: new Date(2026, 0, 1 + seq++ % 20), actor: owner, ...extra });
const pay = (amount: number, extra: Record<string, unknown> = {}) =>
  recordPayment({ clientId, payeeId: payee._id, amount, method: "cash", actor: owner, ...extra } as never);
const billNow = async (billId: Types.ObjectId) => (await Bill.findById(billId).lean())!;
const fail = async (p: Promise<unknown>, status: number, text?: RegExp) => {
  const error = await p.then(() => null, (e) => e);
  expect(error).toBeInstanceOf(MoneyError);
  expect(error.status).toBe(status);
  if (text) expect(error.message).toMatch(text);
};

describe("createBill", () => {
  it("makes an open bill, and the same sourceKey twice gives the first bill", async () => {
    const a = await bill(100000, { sourceKey: "batch:1" });
    const b = await bill(100000, { sourceKey: "batch:1" });
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(String(b.bill._id)).toBe(String(a.bill._id));
    expect(await Bill.countDocuments()).toBe(1);
  });

  it("refuses items that don't add up to the total, and fractions of a paisa", async () => {
    await fail(bill(1000, { items: [{ name: "Sand", amount: 400 }] }), 400, /add up/);
    await fail(bill(1000.5), 400, /whole/);
    await fail(bill(0), 400);
  });

  it("makes a work bill 'submitted' (it can't be paid until approved)", async () => {
    const { bill: w } = await bill(50000, { kind: "work" });
    expect(w.status).toBe("submitted");
    await fail(pay(50000, { allocations: [{ billId: w._id }] }), 409);
  });

  it("is refused for staff without payment rights", async () => {
    await fail(bill(1000, { actor: staff }), 403);
  });
});

describe("recordPayment", () => {
  it("part payment: bill stays open with the right due", async () => {
    const { bill: b } = await bill(100000);
    const { payment } = await pay(30000, { allocations: [{ billId: b._id }] });
    expect(payment.amount).toBe(30000);
    const after = await billNow(b._id);
    expect(after.paid).toBe(30000);
    expect(after.status).toBe("open");
    expect((await balances({ clientId, payeeId: payee._id })).total.due).toBe(70000);
  });

  it("pays the picked bills in full and closes them", async () => {
    const a = await bill(10000);
    const b = await bill(20000);
    await pay(30000, { allocations: [{ billId: a.bill._id }, { billId: b.bill._id }] });
    expect((await billNow(a.bill._id)).status).toBe("paid");
    expect((await billNow(b.bill._id)).status).toBe("paid");
  });

  it("oldest first when no bills are picked", async () => {
    const old = await bill(10000, { billDate: new Date(2026, 0, 1) });
    const mid = await bill(10000, { billDate: new Date(2026, 1, 1) });
    const recent = await bill(10000, { billDate: new Date(2026, 2, 1) });
    await pay(15000);
    expect((await billNow(old.bill._id)).paid).toBe(10000);
    expect((await billNow(mid.bill._id)).paid).toBe(5000);
    expect((await billNow(recent.bill._id)).paid).toBe(0);
  });

  it("refuses more than the due unless it is an advance", async () => {
    const { bill: b } = await bill(10000);
    await fail(pay(15000), 400, /Advance/);
    await fail(pay(15000, { allocations: [{ billId: b._id, amount: 15000 }] }), 400, /above/);
    expect((await billNow(b._id)).paid).toBe(0);
    expect(await PayeePayment.countDocuments()).toBe(0);
  });

  it("keeps the extra as an advance on a site, and balances show it", async () => {
    const { bill: b } = await bill(10000);
    const { payment } = await pay(15000, { asAdvance: true, advanceProjectId: siteA });
    expect(payment.allocations.map((x) => x.amount)).toEqual([10000]);
    expect(String(payment.advanceProjectId)).toBe(String(siteA));
    expect((await billNow(b._id)).status).toBe("paid");
    const bal = await balances({ clientId, payeeId: payee._id });
    expect(bal.total.advance).toBe(5000);
    expect(bal.total.due).toBe(0);
  });

  it("an advance needs its site", async () => {
    await fail(pay(5000, { asAdvance: true }), 400, /site/);
  });

  it("the same requestId twice is saved once and answers the same", async () => {
    const { bill: b } = await bill(100000);
    const first = await pay(30000, { allocations: [{ billId: b._id }], requestId: "req-1" });
    const second = await pay(30000, { allocations: [{ billId: b._id }], requestId: "req-1" });
    expect(second.replayed).toBe(true);
    expect(String(second.payment._id)).toBe(String(first.payment._id));
    expect(await PayeePayment.countDocuments()).toBe(1);
    expect((await billNow(b._id)).paid).toBe(30000);
  });

  it("two payments at the same moment can never pay above the due", async () => {
    const { bill: b } = await bill(10000);
    const results = await Promise.allSettled([
      pay(8000, { allocations: [{ billId: b._id }], requestId: "x1" }),
      pay(8000, { allocations: [{ billId: b._id }], requestId: "x2" }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect((await billNow(b._id)).paid).toBe(8000);
    expect(await PayeePayment.countDocuments()).toBe(1);
  });

  it("two payments together that fit both go through", async () => {
    const { bill: b } = await bill(10000);
    const results = await Promise.all([
      pay(4000, { allocations: [{ billId: b._id }], requestId: "y1" }),
      pay(6000, { allocations: [{ billId: b._id }], requestId: "y2" }),
    ]);
    expect(results).toHaveLength(2);
    const after = await billNow(b._id);
    expect(after.paid).toBe(10000);
    expect(after.status).toBe("paid");
  });

  it("a failure halfway saves nothing (not the payment, not the first bill)", async () => {
    const a = await bill(10000);
    const b = await bill(10000);
    await Bill.updateOne({ _id: b.bill._id }, { $set: { status: "void" } }); // goes wrong on the second bill
    await fail(pay(20000, { allocations: [{ billId: a.bill._id }, { billId: b.bill._id }] }), 409);
    expect((await billNow(a.bill._id)).paid).toBe(0);
    expect(await PayeePayment.countDocuments()).toBe(0);
  });

  it("only owner, admin and a partner on their own site may record", async () => {
    const { bill: b } = await bill(10000);
    await fail(pay(1000, { allocations: [{ billId: b._id }], actor: staff }), 403);
    await fail(pay(1000, { allocations: [{ billId: b._id }], actor: partnerOn(siteB) }), 403);
    await pay(1000, { allocations: [{ billId: b._id }], actor: partnerOn(siteA) });
    await pay(1000, { allocations: [{ billId: b._id }], actor: admin });
    expect((await billNow(b._id)).paid).toBe(2000);
  });

  it("nobody pays their own contract", async () => {
    const staffId = id();
    const contractor = await Payee.create({ clientId, type: "contractor", name: "Ramesh", staffId });
    const { bill: w } = await createBill({ clientId, projectId: siteA, payeeId: contractor._id, kind: "work", total: 5000, status: "open", actor: owner });
    await fail(
      recordPayment({ clientId, payeeId: contractor._id, amount: 5000, method: "cash", actor: { id: String(staffId), role: "admin", staffId: String(staffId) }, allocations: [{ billId: w._id }] }),
      403
    );
  });

  it("a bill of another company or another payee can't be paid", async () => {
    const other = await Payee.create({ clientId, type: "vendor", name: "Other vendor" });
    const { bill: b } = await createBill({ clientId, projectId: siteA, payeeId: other._id, kind: "material", total: 1000, actor: owner });
    await fail(pay(1000, { allocations: [{ billId: b._id }] }), 404);
  });

  it("closes the promise of a bill when it is paid in full", async () => {
    const { bill: b } = await bill(10000);
    await PaymentCommitment.create({
      clientId, projectId: siteA, projectName: "A", entityType: "material", entityId: id(), billId: b._id,
      entityLabel: "Cement", amountDue: 100, totalCost: 100, commitmentDate: new Date(Date.now() + 86400000), status: "pending",
    });
    await pay(4000, { allocations: [{ billId: b._id }] });
    expect(((await PaymentCommitment.findOne({ billId: b._id }).lean()) as unknown as { status: string }).status).toBe("pending");
    await pay(6000, { allocations: [{ billId: b._id }] });
    const c = (await PaymentCommitment.findOne({ billId: b._id }).lean()) as unknown as { status: string; resolvedReason: string };
    expect(c.status).toBe("resolved");
    expect(c.resolvedReason).toBe("paid_full");
  });
});

describe("partnership sites", () => {
  const partnerId = String(id());
  beforeEach(async () => {
    await Partnership.create({
      clientId, projectId: siteA, projectName: "Site A", status: "active",
      partners: [{ partnerId, name: "Asha", partnerType: "owner", status: "active" }],
    } as never);
  });

  it("needs to know who paid, and writes the partner account in rupees", async () => {
    const { bill: b } = await bill(150050);
    await fail(pay(150050, { allocations: [{ billId: b._id }] }), 400, /who paid/i);
    expect((await billNow(b._id)).paid).toBe(0);
    const { payment } = await pay(150050, { allocations: [{ billId: b._id }], paidBy: { type: "partner", partnerId } });
    const lines = await PartnershipTransaction.find({}).lean();
    expect(lines).toHaveLength(1);
    expect(lines[0].amount).toBe(1500.5);
    expect(lines[0].paidFrom).toBe("partner");
    expect(lines[0].category).toBe("material");
    expect(lines[0].source.ids).toContain(String(payment._id));
  });

  it("one payment can't cover a partnership site and another site", async () => {
    const a = await bill(1000, {}, siteA);
    const b = await bill(1000, {}, siteB);
    await fail(pay(2000, { allocations: [{ billId: a.bill._id }, { billId: b.bill._id }], paidBy: { type: "pool" } }), 400, /one site/);
    expect(await PayeePayment.countDocuments()).toBe(0);
  });

  it("a payment on a site without a partnership may cover several sites", async () => {
    const b = await bill(1000, {}, siteB);
    const c = await bill(1000, {}, id());
    await pay(2000, { allocations: [{ billId: b.bill._id }, { billId: c.bill._id }] });
    expect(await PartnershipTransaction.countDocuments()).toBe(0);
  });

  it("a failure after the bills were paid (the partner account write) saves nothing", async () => {
    const { bill: b } = await bill(1000);
    const spy = jest.spyOn(PartnershipTransaction, "insertMany").mockRejectedValueOnce(new Error("disk full"));
    await expect(pay(1000, { allocations: [{ billId: b._id }], paidBy: { type: "pool" } })).rejects.toThrow("disk full");
    spy.mockRestore();
    expect((await billNow(b._id)).paid).toBe(0);
    expect(await PayeePayment.countDocuments()).toBe(0);
  });

  it("a partner not in the partnership is refused", async () => {
    const { bill: b } = await bill(1000);
    await fail(pay(1000, { allocations: [{ billId: b._id }], paidBy: { type: "partner", partnerId: String(id()) } }), 400);
  });
});

describe("addDiscount and voidBill", () => {
  it("owner or admin gives a discount; due goes down; a full discount closes the bill", async () => {
    const { bill: b } = await bill(10000);
    await addDiscount({ clientId, billId: b._id, amount: 2000, reason: "Early payment", actor: admin });
    expect((await balances({ clientId, payeeId: payee._id })).total.due).toBe(8000);
    await pay(8000, { allocations: [{ billId: b._id }] });
    expect((await billNow(b._id)).status).toBe("paid");
  });

  it("a discount can't go above the due, or be given by a partner or without a reason", async () => {
    const { bill: b } = await bill(10000);
    await pay(9000, { allocations: [{ billId: b._id }] });
    await fail(addDiscount({ clientId, billId: b._id, amount: 2000, reason: "x", actor: owner }), 409);
    await fail(addDiscount({ clientId, billId: b._id, amount: 500, reason: "x", actor: partnerOn(siteA) }), 403);
    await fail(addDiscount({ clientId, billId: b._id, amount: 500, reason: "", actor: owner }), 400, /reason/);
    expect((await billNow(b._id)).discount).toBe(0);
  });

  it("voids an unpaid bill with a reason, never one with money paid", async () => {
    const a = await bill(10000);
    const b = await bill(10000);
    await pay(1000, { allocations: [{ billId: b.bill._id }] });
    await voidBill({ clientId, billId: a.bill._id, reason: "Wrong entry", actor: owner });
    expect((await billNow(a.bill._id)).status).toBe("void");
    await fail(voidBill({ clientId, billId: b.bill._id, reason: "x", actor: owner }), 409);
    await fail(voidBill({ clientId, billId: a.bill._id, reason: "x", actor: staff }), 403);
    expect((await balances({ clientId, payeeId: payee._id })).total.due).toBe(9000);
  });
});

describe("advance", () => {
  it("is used for a later bill: payment amount stays, an allocation is added", async () => {
    const { payment } = await pay(5000, { asAdvance: true, advanceProjectId: siteA });
    const { bill: b } = await bill(8000);
    await useAdvance({ clientId, paymentId: payment._id, billId: b._id, amount: 3000, actor: owner });
    const p = (await PayeePayment.findById(payment._id).lean())!;
    expect(p.amount).toBe(5000);
    expect(p.allocations.map((x) => x.amount)).toEqual([3000]);
    expect((await billNow(b._id)).paid).toBe(3000);
    const bal = await balances({ clientId, payeeId: payee._id });
    expect(bal.total.advance).toBe(2000);
    expect(bal.total.due).toBe(5000);
  });

  it("can't use more than is left, for another site, or twice at once", async () => {
    const { payment } = await pay(5000, { asAdvance: true, advanceProjectId: siteA });
    const { bill: b } = await bill(8000);
    const other = await bill(8000, {}, siteB);
    await fail(useAdvance({ clientId, paymentId: payment._id, billId: b._id, amount: 6000, actor: owner }), 409);
    await fail(useAdvance({ clientId, paymentId: payment._id, billId: other.bill._id, amount: 1000, actor: owner }), 400, /site/);
    const results = await Promise.allSettled([
      useAdvance({ clientId, paymentId: payment._id, billId: b._id, amount: 4000, actor: owner }),
      useAdvance({ clientId, paymentId: payment._id, billId: b._id, amount: 4000, actor: owner }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((await billNow(b._id)).paid).toBe(4000);
  });
});

describe("reversePayment", () => {
  it("only owner or admin; the bill is due again; both entries stay; a second reversal is refused", async () => {
    const { bill: b } = await bill(10000);
    const { payment } = await pay(10000, { allocations: [{ billId: b._id }] });
    await fail(reversePayment({ clientId, paymentId: payment._id, reason: "Wrong", actor: staff }), 403);
    await fail(reversePayment({ clientId, paymentId: payment._id, reason: "Wrong", actor: partnerOn(siteA) }), 403);
    await fail(reversePayment({ clientId, paymentId: payment._id, reason: "", actor: owner }), 400, /reason/);
    const { reversal } = await reversePayment({ clientId, paymentId: payment._id, reason: "Wrong", actor: admin });
    expect(String(reversal.reversesId)).toBe(String(payment._id));
    const after = await billNow(b._id);
    expect(after.paid).toBe(0);
    expect(after.status).toBe("open");
    expect(await PayeePayment.countDocuments()).toBe(2);
    await fail(reversePayment({ clientId, paymentId: payment._id, reason: "Again", actor: owner }), 409);
    await fail(reversePayment({ clientId, paymentId: reversal._id, reason: "undo undo", actor: owner }), 409);
    expect((await balances({ clientId, payeeId: payee._id })).total.due).toBe(10000);
  });

  it("takes an advance away, and voids the partner account line", async () => {
    const partnerId = String(id());
    await Partnership.create({
      clientId, projectId: siteA, projectName: "Site A", status: "active",
      partners: [{ partnerId, name: "Asha", partnerType: "owner", status: "active" }],
    } as never);
    const { payment } = await pay(5000, { asAdvance: true, advanceProjectId: siteA, paidBy: { type: "pool" } });
    expect(await PartnershipTransaction.countDocuments({ status: "active" })).toBe(1);
    await reversePayment({ clientId, paymentId: payment._id, reason: "Wrong", actor: owner });
    expect(await PartnershipTransaction.countDocuments({ status: "active" })).toBe(0);
    expect(await PartnershipTransaction.countDocuments({ status: "void" })).toBe(1);
    expect((await balances({ clientId, payeeId: payee._id })).total.advance).toBe(0);
  });

  it("can't reverse a payment whose advance was used at the same moment into a wrong total", async () => {
    const { payment } = await pay(5000, { asAdvance: true, advanceProjectId: siteA });
    const { bill: b } = await bill(8000);
    await Promise.allSettled([
      useAdvance({ clientId, paymentId: payment._id, billId: b._id, amount: 3000, actor: owner }),
      reversePayment({ clientId, paymentId: payment._id, reason: "Wrong", actor: owner }),
    ]);
    expect(await findBillMismatches({ clientId })).toEqual([]);
    const bal = await balances({ clientId, payeeId: payee._id });
    expect(bal.total.advance).toBe(0);
    expect(bal.total.due).toBe(8000);
  });
});

describe("balances", () => {
  it("is the one place for totals, per site and per vendor", async () => {
    const other = await Payee.create({ clientId, type: "vendor", name: "Other" });
    await bill(10000, { held: 1000 });
    await bill(20000, {}, siteB);
    await createBill({ clientId, projectId: siteA, payeeId: other._id, kind: "material", total: 5000, actor: owner });
    await pay(3000);
    const all = await balances({ clientId });
    expect(all.total).toMatchObject({ billed: 35000, held: 1000, paid: 3000, due: 31000 });
    expect(all.byPayee).toHaveLength(2);
    expect((await balances({ clientId, projectId: siteB })).total.due).toBe(20000);
    expect((await balances({ clientId, payeeId: other._id })).total.due).toBe(5000);
    expect((await balances({ clientId: id() })).total.due).toBe(0);
  });

  it("counts work bills not yet approved separately, never as due", async () => {
    await bill(50000, { kind: "work" });
    const bal = await balances({ clientId });
    expect(bal.total.due).toBe(0);
    expect(bal.total.awaitingApproval).toBe(50000);
  });
});

describe("findBillMismatches (the nightly check)", () => {
  it("is quiet when paid matches the payments, and names a bill that doesn't", async () => {
    const { bill: b } = await bill(10000);
    const { payment } = await pay(6000, { allocations: [{ billId: b._id }] });
    await reversePayment({ clientId, paymentId: payment._id, reason: "x", actor: owner });
    await pay(2000, { allocations: [{ billId: b._id }] });
    expect(await findBillMismatches({ clientId })).toEqual([]);
    await mongoose.connection.collection("bills").updateOne({ _id: b._id }, { $set: { paid: 9999 } });
    const found = await findBillMismatches({ clientId });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ billId: String(b._id), billPaid: 9999, fromPayments: 2000 });
  });
});
