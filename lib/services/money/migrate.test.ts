/* eslint-disable @typescript-eslint/no-explicit-any -- stored documents */
// Step 11: the move of old data, on the local test database (never a real one).
jest.mock("@/lib/db", () => ({ __esModule: true, default: jest.fn(async () => undefined) }));
jest.mock("@/lib/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

import mongoose, { Types } from "mongoose";
import { Bill } from "@/lib/models/Xsite/Bill";
import { Payee } from "@/lib/models/Xsite/Payee";
import { PayeePayment } from "@/lib/models/Xsite/PayeePayment";
import { balances } from "./index";
import { findBillMismatches } from "./check";
import { mirrorPurchase } from "./mirror";
import { migratePayments, similarNames } from "./migrate";
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import { COMPANY, SITE_A, seedProject } from "@/lib/testing/materialHarness";

jest.setTimeout(60_000);

const id = (n: string) => new Types.ObjectId(n);
const CEMENT = "64b000000000000000000e01";
const SAND = "64b000000000000000000e02";
const STEEL = "64b000000000000000000e03";
const ORDER_BATCH = "64b000000000000000000e04";
const MOVED_IN = "64b000000000000000000e05";
const IMPORTED = "64b000000000000000000e06";
const GRAVEL = "64b000000000000000000e08";
const ORDER = "64b000000000000000000f01";
const VENDOR = "64b000000000000000000f02";
const STAFF = "64b000000000000000000f03";
const CONTRACT = "64b000000000000000000f04";

const col = (name: string) => mongoose.connection.collection(name);
const counts = async () => ({
  bills: await Bill.countDocuments(),
  payments: await PayeePayment.countDocuments(),
  payees: await Payee.countDocuments(),
});

async function seedOldData() {
  await seedProject(SITE_A, {
    batches: [
      { _id: CEMENT, qnt: 40, perUnitCost: 350, totalCost: 35000, contractor_name: "Shree Traders", paymentStatus: "partial", amountPaid: 15000 },
      { _id: SAND, name: "Sand", unit: "brass", qnt: 5, perUnitCost: 1000, paymentStatus: "unpaid", amountPaid: 0 },
      { _id: STEEL, name: "Steel", unit: "kg", qnt: 50, perUnitCost: 60, contractor_name: "Shree Trader" },
      { _id: ORDER_BATCH, name: "Bricks", unit: "nos", qnt: 0, perUnitCost: 9, totalCost: 18000, paymentStatus: "full", amountPaid: 18000 },
      { _id: MOVED_IN, name: "Tiles", unit: "box", qnt: 4, perUnitCost: 500, totalCost: 2000, billAmount: 0, paymentStatus: "unpaid", amountPaid: 0 },
      { _id: GRAVEL, name: "Gravel", unit: "brass", qnt: 1, perUnitCost: 1000, totalCost: 1000, paymentStatus: "unpaid", amountPaid: 0, contractor_name: "Shree Trader" },
      { _id: IMPORTED, name: "Paint", unit: "ltr", qnt: 10, perUnitCost: 500, totalCost: 5000, paymentStatus: "unpaid", amountPaid: 0, contractor_name: "Asian Paints" },
    ],
  });
  // fields the test seeder does not carry
  await col("projects").updateOne({ _id: id(SITE_A) }, { $set: { "MaterialAvailable.$[o].orderId": id(ORDER), "MaterialAvailable.$[i].importId": "imp1" } }, {
    arrayFilters: [{ "o._id": id(ORDER_BATCH) }, { "i._id": id(IMPORTED) }],
  });
  await col("partnershiptransactions").insertOne({
    partnershipId: new Types.ObjectId(), clientId: id(COMPANY), projectId: id(SITE_A), kind: "payment", category: "material", amount: 10000,
    paidFrom: "partner", partnerId: "p1", partnerName: "Asha", source: { entity: "material", ids: [CEMENT] }, date: new Date("2026-03-05"), status: "active",
  });
  await col("vendors").insertOne({ _id: id(VENDOR), shopName: "Patil Cement" });
  await col("materialorders").insertOne({
    _id: id(ORDER), orderNo: "VND-0001-000001", clientId: id(COMPANY), projectId: id(SITE_A), vendorId: id(VENDOR), status: "received",
    items: [{ qty: 2000, qtyDelivered: 2000, priceAtOrder: 900, gstRate: 0 }],
    totals: { subtotal: 1800000, gst: 0, delivery: 100000, grand: 1900000 },
    materialBatchIds: [id(ORDER_BATCH)],
    payment: {
      amountPaid: 1900000, status: "paid",
      history: [
        { amount: 1000000, method: "upi", note: "UPI 1", at: new Date("2026-04-01"), byName: "Owner" },
        { amount: 900000, method: "cash", at: new Date("2026-04-10") },
      ],
    },
    updatedAt: new Date("2026-04-10"),
  });
  await col("staffs").insertOne({ _id: id(STAFF), firstName: "Ramesh", lastName: "Patil" });
  await col("contractors").insertOne({
    _id: id(CONTRACT), projectId: id(SITE_A), staffId: id(STAFF), contractType: "Plastering", totalAmount: 50000, usedAmount: 15000, totalPaid: 20000,
    payments: [
      { _id: new Types.ObjectId(), amount: 12000, paymentDate: new Date("2026-05-01"), paymentType: "advance", notes: "First" },
      { _id: new Types.ObjectId(), amount: 8000, paymentDate: new Date("2026-05-20"), paymentType: "weekly", notes: "" },
    ],
    createdAt: new Date("2026-04-20"),
  });
  await col("paymentcommitments").insertOne({
    clientId: id(COMPANY), projectId: id(SITE_A), projectName: "Site A", entityType: "material", entityId: new Types.ObjectId(),
    entityLabel: "Gone Material", vendorName: "Old Vendor", amountDue: 700, totalCost: 700, commitmentDate: new Date("2026-06-01"), status: "overdue",
  });
}

beforeAll(async () => {
  await startTestDatabase();
  await Promise.all([Bill, Payee, PayeePayment].map((m) => m.syncIndexes()));
}, 120000);
afterAll(stopTestDatabase);
beforeEach(async () => {
  await clearTestDatabase();
  await seedOldData();
});

describe("a dry run", () => {
  it("writes nothing, and reports what it would make", async () => {
    const report = await migratePayments({ apply: false });
    expect(report.apply).toBe(false);
    expect(await counts()).toEqual({ bills: 0, payments: 0, payees: 0 });
    expect(report.created.bills).toBeGreaterThan(0);
    expect(report.created.payments).toBeGreaterThan(0);
  });
});

describe("applying it", () => {
  it("makes the bills and payments from stock, shop orders and contracts", async () => {
    const report = await migratePayments({ apply: true });
    const bills = (await Bill.find({}).lean()) as any[];
    const bySource = (key: string) => bills.find((b) => b.sourceKey === key);

    // stock: a bill of the whole cost, payments for what was paid (the dated partnership line first)
    const cement = bySource(`migrate:batch:${CEMENT}`);
    expect(cement).toMatchObject({ kind: "material", total: 3500000, paid: 1500000, status: "open" });
    const cementPayments = (await PayeePayment.find({ requestId: new RegExp(`^migrate:batch:${CEMENT}`) }).sort({ date: 1 }).lean()) as any[];
    const byAmount = [...cementPayments].sort((a, b) => b.amount - a.amount);
    expect(byAmount.map((p) => p.amount)).toEqual([1000000, 500000]);
    expect(byAmount[0].note).toBe("Paid by Asha");
    expect(new Date(byAmount[0].date).toISOString().slice(0, 10)).toBe("2026-03-05"); // the date is the partnership line's
    expect(byAmount[1].note).toMatch(/date not recorded/);
    expect(String(cement.items[0].batchId)).toBe(CEMENT);
    expect(bySource(`migrate:batch:${SAND}`)).toMatchObject({ total: 100000 * 5, paid: 0 });
    expect(bySource(`migrate:batch:${IMPORTED}`)).toBeTruthy();

    // no bill: no payment info, stock moved in
    expect(bySource(`migrate:batch:${STEEL}`)).toBeUndefined();
    expect(bySource(`migrate:batch:${MOVED_IN}`)).toBeUndefined();

    // the shop order: arrived goods and delivery, its two payments with their method and date
    const order = bySource(`migrate:order:${ORDER}`);
    expect(order).toMatchObject({ kind: "shop_order", total: 1900000, paid: 1900000, status: "paid" });
    expect(String(order.items[0].batchId)).toBe(ORDER_BATCH);
    const orderPayments = (await PayeePayment.find({ requestId: new RegExp(`^migrate:order:${ORDER}`) }).sort({ date: 1 }).lean()) as any[];
    expect(orderPayments.map((p) => [p.amount, p.method])).toEqual([[1000000, "upi"], [900000, "cash"]]);
    expect(orderPayments[0].note).toMatch(/UPI 1/);
    expect(((await Payee.findById(order.payeeId).lean()) as any)).toMatchObject({ name: "Patil Cement", vendorId: id(VENDOR) });

    // the contract: one opening work bill waiting for the owner, its payments kept ahead
    const opening = bySource(`migrate:contract:${CONTRACT}`);
    expect(opening).toMatchObject({ kind: "work", status: "submitted", total: 2000000 }); // higher of 15,000 used and 20,000 paid
    const contractPayments = (await PayeePayment.find({ requestId: new RegExp(`^contractor:${CONTRACT}:`) }).lean()) as any[];
    expect(contractPayments.map((p) => p.amount).sort()).toEqual([1200000, 800000]);
    expect(contractPayments[0].reference).toBe("Method not recorded");
    expect((await balances({ clientId: COMPANY })).total.awaitingApproval).toBe(2000000);
    expect(report.check.contractsToConfirm).toEqual([expect.objectContaining({ contractor: "Ramesh Patil", opening: 2000000, paid: 2000000 })]);

    expect(await findBillMismatches({ clientId: COMPANY })).toEqual([]);
  });

  it("explains every difference between old and new totals", async () => {
    const report = await migratePayments({ apply: true });
    const [p] = report.projects;
    // old: stock bills 35000 + 5000 + 3000(steel, no info) ... only what is tracked is compared
    expect(p.unexplained).toEqual({ billed: 0, paid: 0 });
    expect(p.differences.map((d) => d.kind).sort()).toEqual(["no payment info", "shop orders"]);
    const orders = p.differences.find((d) => d.kind === "shop orders")!;
    expect(orders).toMatchObject({ billed: 100000, paid: 100000 }); // the delivery charge ₹1,000
    expect(p.old.due).toBe(2000000 + 500000 + 500000 + 100000); // cement 20,000, sand 5,000, paint 5,000, gravel 1,000 in paise
  });

  it("lists, and does not change, what needs the owner", async () => {
    const report = await migratePayments({ apply: true });
    const c = report.check;
    expect(c.batchesWithoutPaymentInfo).toEqual([expect.objectContaining({ name: "Steel", vendor: "Shree Trader", amount: 300000 })]);
    expect(c.importDuesWithoutPromise).toEqual([expect.objectContaining({ name: "Paint", due: 500000 })]);
    expect(c.orphanPromises).toEqual([expect.objectContaining({ label: "Gone Material", amountDue: 70000 })]);
    expect(c.similarVendorNames).toEqual([{ clientId: COMPANY, names: ["Shree Traders", "Shree Trader"] }]);
    expect(await col("paymentcommitments").countDocuments({ status: "overdue" })).toBe(1); // not closed
    expect(await Payee.countDocuments({ mergedInto: { $exists: true } })).toBe(0); // nothing merged
  });

  it("running it twice changes nothing", async () => {
    await migratePayments({ apply: true });
    const before = await counts();
    const bills = await Bill.find({}).sort({ _id: 1 }).lean();
    const second = await migratePayments({ apply: true });
    expect(second.created).toEqual({ payees: 0, bills: 0, payments: 0 });
    expect(await counts()).toEqual(before);
    expect(await Bill.find({}).sort({ _id: 1 }).lean()).toEqual(bills);
    expect(second.projects[0].unexplained).toEqual({ billed: 0, paid: 0 });
  });

  it("only makes what the live mirror has not: a batch bought partly before and partly after bills existed", async () => {
    // 400 of the cement was bought after this version (bill by the mirror, paid 100); 600 before
    await mirrorPurchase({
      clientId: COMPANY, projectId: SITE_A, anchorId: "act1",
      lines: [{ batchId: CEMENT, name: "Cement", unit: "bags", qty: 1, rate: 400, amount: 400, vendorName: "Shree Traders", paid: 100 }],
    });
    await col("projects").updateOne(
      { _id: id(SITE_A), "MaterialAvailable._id": id(CEMENT) },
      { $set: { "MaterialAvailable.$.totalCost": 1000, "MaterialAvailable.$.amountPaid": 700 } }
    );
    await col("partnershiptransactions").deleteMany({});
    await migratePayments({ apply: true, projectId: SITE_A });
    const bills = (await Bill.find({ "items.batchId": id(CEMENT) }).sort({ createdAt: 1 }).lean()) as any[];
    expect(bills.map((b) => [b.sourceKey?.startsWith("migrate") ? "migrated" : "live", b.total])).toEqual([["live", 40000], ["migrated", 60000]]);
    expect(bills.reduce((s, b) => s + b.paid, 0)).toBe(70000);
    expect(bills.reduce((s, b) => s + b.total, 0)).toBe(100000);
    expect(await findBillMismatches({ clientId: COMPANY })).toEqual([]);
  });

  it("a run that stopped halfway is finished by the next run, with no payment lost or counted twice", async () => {
    const money = jest.requireActual("./index");
    const real = money.recordPayment;
    let calls = 0;
    const spy = jest.spyOn(require("./index"), "recordPayment").mockImplementation(async (...args: unknown[]) => {
      if (++calls === 2) throw new Error("server stopped");
      return real(...args);
    });
    await expect(migratePayments({ apply: true })).rejects.toThrow("server stopped");
    spy.mockRestore();
    const second = await migratePayments({ apply: true });
    expect(second.projects[0].unexplained).toEqual({ billed: 0, paid: 0 });
    const cement = (await Bill.findOne({ sourceKey: `migrate:batch:${CEMENT}` }).lean()) as any;
    expect(cement.paid).toBe(1500000);
    const third = await migratePayments({ apply: true });
    expect(third.created).toEqual({ payees: 0, bills: 0, payments: 0 });
    expect(await findBillMismatches({ clientId: COMPANY })).toEqual([]);
  });

  it("only moves one company when asked", async () => {
    const report = await migratePayments({ apply: true, clientId: new Types.ObjectId() });
    expect(report.projects).toEqual([]);
    expect(await counts()).toEqual({ bills: 0, payments: 0, payees: 0 });
  });
});

describe("similar vendor names", () => {
  it("groups names that may be one vendor, and never groups different ones", () => {
    expect(similarNames(["Shree Traders", "Shree Trader", "SHREE  TRADERS", "Patil Cement", "Patel Cement Co", "Asian Paints"])).toEqual([
      ["Shree Traders", "Shree Trader", "SHREE  TRADERS"],
      ["Patil Cement", "Patel Cement Co"],
    ]);
  });
});
