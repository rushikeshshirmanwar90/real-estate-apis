/* eslint-disable @typescript-eslint/no-explicit-any -- stored documents and route answers */
// Plan step 10: what the old routes save also appears as bills and payments, on a real test database.
jest.mock("@/lib/db", () => ({ __esModule: true, default: jest.fn(async () => undefined) }));
jest.mock("@/lib/utils/redis-helpers", () => jest.requireActual("@/lib/testing/materialHarness").fakeRedisHelpers);
jest.mock("@/lib/auth", () => ({
  ...jest.requireActual("@/lib/auth"),
  checkValidClient: jest.fn(async () => jest.requireActual("@/lib/testing/materialHarness").ownerSession),
}));
jest.mock("@/lib/auth/session", () => ({
  ...jest.requireActual("@/lib/auth/session"),
  projectAccessError: async () => null,
  scopeAccessError: async () => null,
  clientAccessError: () => null,
}));
jest.mock("@/lib/services/notificationService", () => ({
  notifyMaterialActivityCreated: jest.fn(async () => ({ success: true, deliveredCount: 0, recipientCount: 0, errors: [] })),
}));

import mongoose, { Types } from "mongoose";
import { POST as buy, PATCH as edit, DELETE as remove } from "@/app/api/(Xsite)/material/route";
import { POST as addStock } from "@/app/api/(Xsite)/material/add-stock/route";
import { POST as pay } from "@/app/api/(Xsite)/material/payment/route";
import { POST as transfer } from "@/app/api/(Xsite)/material/transfer/route";
import { applyImport, undoImport, type ProjectContext } from "@/lib/services/materialImportStore";
import { planImport } from "@/lib/services/materialImport";
import { Bill } from "@/lib/models/Xsite/Bill";
import { Payee } from "@/lib/models/Xsite/Payee";
import { PayeePayment } from "@/lib/models/Xsite/PayeePayment";
import { MoneyRequest } from "@/lib/models/Xsite/MoneyRequest";
import { balances } from "./index";
import { findBillMismatches } from "./check";
import { mirrorContractDeleted, mirrorContractorPayment, mirrorOrderReceipt, mirrorPayment } from "./mirror";
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import { COMPANY, SITE_A, SITE_B, call, readBatch, readProject, seedProject } from "@/lib/testing/materialHarness";

jest.setTimeout(60_000);
const CEMENT = "64b000000000000000000e01";
const unpaidCement = { _id: CEMENT, qnt: 100, perUnitCost: 350, contractor_name: "Shree Traders", paymentStatus: "unpaid" as const, amountPaid: 0 };

const purchase = (extra: Record<string, unknown> = {}) =>
  call(buy, "POST", "/api/material", [
    { projectId: SITE_A, materialName: "Cement", unit: "bags", specs: {}, qnt: 10, perUnitCost: 400, contractor_name: "Shree Traders", ...extra },
  ]);
const bills = async (filter: Record<string, unknown> = {}) => (await Bill.find(filter).sort({ createdAt: 1 }).lean()) as any[];
const payments = async () => (await PayeePayment.find({}).sort({ createdAt: 1 }).lean()) as any[];

beforeAll(async () => {
  for (const level of ["log", "warn", "error"] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  await startTestDatabase();
  await Promise.all([Bill, Payee, PayeePayment, MoneyRequest].map((m) => m.syncIndexes()));
});
afterAll(stopTestDatabase);
beforeEach(clearTestDatabase);

describe("Add material", () => {
  it("makes a bill for the vendor, and a payment for what was paid; the old fields are still written", async () => {
    await seedProject(SITE_A);
    const res = await purchase({ paymentStatus: "partial", amountPaid: 1500, commitmentDate: "2026-12-30" });
    expect(res.status).toBe(200);
    const batchId = res.body.results[0].material._id;
    const [bill] = await bills();
    expect(bill).toMatchObject({ kind: "material", total: 400000, paid: 150000, status: "open", discount: 0 });
    expect(String(bill.projectId)).toBe(SITE_A);
    expect(String(bill.items[0].batchId)).toBe(batchId);
    expect(bill.items[0]).toMatchObject({ name: "Cement", qty: 10, rate: 40000, amount: 400000 });
    const payee = (await Payee.findById(bill.payeeId).lean()) as any;
    expect(payee).toMatchObject({ name: "Shree Traders", type: "vendor" });
    const [payment] = await payments();
    expect(payment).toMatchObject({ amount: 150000, method: "other" });
    expect(payment.allocations).toHaveLength(1);
    expect(await readBatch(SITE_A, batchId)).toMatchObject({ amountPaid: 1500, paymentStatus: "partial" });
    expect((await balances({ clientId: COMPANY })).total).toMatchObject({ billed: 400000, paid: 150000, due: 250000 });
  });

  it("an unpaid purchase without a vendor goes to 'Vendor not recorded'; fully paid closes the bill", async () => {
    await seedProject(SITE_A);
    await purchase({ contractor_name: undefined, paymentStatus: "full", amountPaid: 4000 });
    const [bill] = await bills();
    expect(bill).toMatchObject({ total: 400000, paid: 400000, status: "paid" });
    expect(((await Payee.findById(bill.payeeId).lean()) as any).name).toBe("Vendor not recorded");
  });

  it("a purchase sent twice with one requestId makes one bill and one payment", async () => {
    await seedProject(SITE_A);
    const send = () => purchase({ paymentStatus: "full", amountPaid: 4000, requestId: "buy-7" });
    await send();
    await send();
    expect(await bills()).toHaveLength(1);
    expect(await payments()).toHaveLength(1);
  });

  it("a purchase merged into a batch makes its own bill for the same batch", async () => {
    await seedProject(SITE_A);
    await purchase({ paymentStatus: "unpaid", commitmentDate: "2026-12-30" });
    await purchase({ qnt: 5, paymentStatus: "full", amountPaid: 2000 });
    const all = await bills();
    expect(all.map((b) => b.total)).toEqual([400000, 200000]);
    expect(String(all[0].items[0].batchId)).toBe(String(all[1].items[0].batchId));
    expect((await readProject(SITE_A)).MaterialAvailable).toHaveLength(1);
  });
});

describe("A copy that fails", () => {
  it("never changes the answer of the old route: the purchase is saved, the failure is only logged", async () => {
    await seedProject(SITE_A);
    const spy = jest.spyOn(Bill, "create").mockRejectedValue(new Error("db down") as never);
    const res = await purchase({ paymentStatus: "full", amountPaid: 4000 });
    spy.mockRestore();
    expect(res.status).toBe(200);
    expect(res.body.results[0].success).toBe(true);
    expect((await readProject(SITE_A)).MaterialAvailable).toHaveLength(1);
    expect(await bills()).toHaveLength(0);
  });

  it("stock saved before bills existed can still be edited and deleted as before", async () => {
    await seedProject(SITE_A, { batches: [unpaidCement, { ...unpaidCement, _id: "64b000000000000000000e02", name: "Sand", unit: "brass" }] });
    const edited = await call(edit, "PATCH", `/api/material?projectId=${SITE_A}&materialId=${CEMENT}`, { qnt: 120 });
    expect(edited.status).toBe(200);
    const deleted = await call(remove, "DELETE", `/api/material?projectId=${SITE_A}&materialId=64b000000000000000000e02`);
    expect(deleted.status).toBe(200);
  });
});

describe("Add stock", () => {
  it("makes a bill for the added quantity and a payment", async () => {
    await seedProject(SITE_A, { batches: [unpaidCement] });
    const res = await call(addStock, "POST", "/api/material/add-stock", {
      materialId: CEMENT, clientId: COMPANY, quantity: 10, perUnitCost: 350, contractor_name: "Shree Traders", paymentStatus: "full", amountPaid: 3500,
    });
    expect(res.status).toBe(200);
    const [bill] = await bills();
    expect(bill).toMatchObject({ kind: "material", total: 350000, paid: 350000, status: "paid" });
    expect(String(bill.items[0].batchId)).toBe(res.body.data.material._id);
    expect(await payments()).toHaveLength(1);
  });
});

describe("Material payment", () => {
  it("is put against the bills of that material, oldest first; the partnership account is written once", async () => {
    await seedProject(SITE_A);
    await mongoose.connection.collection("partnerships").insertOne({
      projectId: new Types.ObjectId(SITE_A), clientId: new Types.ObjectId(COMPANY), name: "A", status: "active", partners: [],
    });
    const res = await purchase({ paymentStatus: "unpaid", commitmentDate: "2026-12-30" });
    const batchId = res.body.results[0].material._id;
    await purchase({ qnt: 5, paymentStatus: "unpaid", commitmentDate: "2026-12-30" });
    const paid = await call(pay, "POST", "/api/material/payment", {
      projectId: SITE_A, clientId: COMPANY, materialIds: [batchId], amountPaid: 4500, paidBy: { type: "pool" }, requestId: "pay-9",
    });
    expect(paid.status).toBe(200);
    const all = await bills();
    expect(all.map((b) => b.paid)).toEqual([400000, 50000]);
    expect(all.map((b) => b.status)).toEqual(["paid", "open"]);
    expect(await payments()).toHaveLength(1);
    expect((await payments())[0].amount).toBe(450000);
    // one line in the partnership account (written by the old route), not two
    expect(await mongoose.connection.collection("partnershiptransactions").countDocuments({})).toBe(1);
    expect(await findBillMismatches({ clientId: COMPANY })).toEqual([]);
  });

  it("stock bought before bills existed (no bill) is paid as before, and nothing breaks", async () => {
    await seedProject(SITE_A, { batches: [unpaidCement] });
    const res = await call(pay, "POST", "/api/material/payment", { projectId: SITE_A, clientId: COMPANY, materialIds: [CEMENT], amountPaid: 5000 });
    expect(res.status).toBe(200);
    expect(await readBatch(SITE_A, CEMENT)).toMatchObject({ amountPaid: 5000 });
    expect(await payments()).toHaveLength(0);
  });
});

describe("Transfer", () => {
  it("changes stock only: no bill is made, changed or cancelled", async () => {
    await seedProject(SITE_A);
    await seedProject(SITE_B);
    const res = await purchase({ paymentStatus: "unpaid", commitmentDate: "2026-12-30" });
    const batchId = res.body.results[0].material._id;
    const before = await bills();
    const moved = await call(transfer, "POST", "/api/material/transfer", {
      fromProjectId: SITE_A, toProjectId: SITE_B, materialName: "Cement", unit: "bags", variantId: batchId, quantity: 4, specs: {}, clientId: COMPANY,
    });
    expect(moved.status).toBe(200);
    expect(await bills()).toEqual(before);
    expect(await payments()).toHaveLength(0);
  });
});

describe("Edit and delete a purchase", () => {
  it("edit with nothing paid: the old bill is cancelled and a new one made for the new total", async () => {
    await seedProject(SITE_A);
    const res = await purchase({ paymentStatus: "unpaid", commitmentDate: "2026-12-30" });
    const batchId = res.body.results[0].material._id;
    const edited = await call(edit, "PATCH", `/api/material?projectId=${SITE_A}&materialId=${batchId}`, { qnt: 20 });
    expect(edited.status).toBe(200);
    const all = await bills();
    expect(all.map((b) => [b.total, b.status])).toEqual([[400000, "void"], [800000, "open"]]);
    expect(all[0].voidReason).toBe("Purchase edited");
    expect((await balances({ clientId: COMPANY })).total.due).toBe(800000);
  });

  it("edit of the quantity, price or vendor after a payment is refused and says to reverse the payment first", async () => {
    await seedProject(SITE_A);
    const res = await purchase({ paymentStatus: "partial", amountPaid: 1000, commitmentDate: "2026-12-30" });
    const batchId = res.body.results[0].material._id;
    const refused = await call(edit, "PATCH", `/api/material?projectId=${SITE_A}&materialId=${batchId}`, { qnt: 20 });
    expect(refused.status).toBe(409);
    expect(refused.body.message).toMatch(/Reverse the payment first/);
    expect((await readBatch(SITE_A, batchId)).qnt).toBe(10);
    const vendor = await call(edit, "PATCH", `/api/material?projectId=${SITE_A}&materialId=${batchId}`, { contractor_name: "Other" });
    expect(vendor.status).toBe(409);
    const nameOnly = await call(edit, "PATCH", `/api/material?projectId=${SITE_A}&materialId=${batchId}`, { name: "Cement OPC" });
    expect(nameOnly.status).toBe(200);
    expect((await bills()).map((b) => b.status)).toEqual(["open"]);
  });

  it("delete with nothing paid cancels the bill with a reason; with a payment it is refused", async () => {
    await seedProject(SITE_A);
    const unpaid = await purchase({ paymentStatus: "unpaid", commitmentDate: "2026-12-30" });
    const del = await call(remove, "DELETE", `/api/material?projectId=${SITE_A}&materialId=${unpaid.body.results[0].material._id}`);
    expect(del.status).toBe(200);
    expect((await bills())[0]).toMatchObject({ status: "void", voidReason: "Purchase deleted" });

    const paid = await purchase({ materialName: "Sand", unit: "brass", perUnitCost: 5000, paymentStatus: "full", amountPaid: 50000 });
    const paidId = paid.body.results[0].material._id;
    const refused = await call(remove, "DELETE", `/api/material?projectId=${SITE_A}&materialId=${paidId}`);
    expect(refused.status).toBe(409);
    expect(refused.body.message).toMatch(/Reverse the payment first/);
    expect(await readBatch(SITE_A, paidId)).not.toBeNull();
    expect((await bills({ status: "paid" }))).toHaveLength(1);
  });
});

describe("Excel import and its undo", () => {
  const ctx: ProjectContext = { projectId: SITE_A, projectName: "Site A", clientId: COMPANY, sections: [], miniSections: [], units: [] };
  const importFile = (purchases: any[]) => {
    const plan = planImport({ purchases, usages: [], sections: [], miniSections: [] });
    expect(plan.errors).toEqual([]);
    return applyImport(ctx, plan, "stock.xlsx", "admin@xsite.in");
  };
  const row = (n: number, extra: Record<string, unknown> = {}) => ({ row: n, material: "Cement", unit: "bags", quantity: 10, rate: 400, vendor: "Shree Traders", ...extra });

  it("makes bills, and payments where an amount was given; undo reverses the payment and cancels the bills", async () => {
    await seedProject(SITE_A);
    const record = await importFile([row(2, { amountPaid: 1000 }), row(3, { material: "Sand", unit: "brass", rate: 5000, quantity: 2 })]);
    const made = await bills();
    expect(made.map((b) => [b.total, b.paid]).sort()).toEqual([[1000000, 0], [400000, 100000]].sort());
    expect(await payments()).toHaveLength(1);

    const undone = await undoImport(String(record._id));
    expect(undone).toMatchObject({ status: "undone" });
    expect((await bills()).every((b) => b.status === "void")).toBe(true);
    const all = await payments();
    expect(all).toHaveLength(2); // the payment and its reversal stay visible
    expect(all.filter((p) => p.reversesId)).toHaveLength(1);
    expect((await balances({ clientId: COMPANY })).total).toMatchObject({ due: 0, paid: 0 });
    expect(await findBillMismatches({ clientId: COMPANY })).toEqual([]);
  });
});

describe("Shop order bills and payments", () => {
  const orderId = new Types.ObjectId();
  const vendorId = new Types.ObjectId();
  const receipt = (extra: Record<string, unknown>) =>
    mirrorOrderReceipt({
      clientId: COMPANY, projectId: SITE_A, orderId, vendorId, shopName: "Patil Cement", orderGrand: 1000000, deliveryCharge: 50000,
      firstReceipt: true, lastReceipt: false, paidNow: 0,
      lines: [{ batchId: new Types.ObjectId(), name: "Cement", unit: "bags", qty: 10, ratePaise: 40000, amountPaise: 400000 }],
      ...extra,
    } as never);

  it("first receipt: goods and delivery; last receipt takes the rest so the bills add up to the order total", async () => {
    await receipt({});
    await receipt({
      firstReceipt: false, lastReceipt: true,
      lines: [{ batchId: new Types.ObjectId(), name: "Steel", unit: "kg", qty: 100, ratePaise: 5000, amountPaise: 500000 }],
    });
    const all = await bills({ orderId });
    expect(all.map((b) => b.total)).toEqual([450000, 550000]);
    expect(all.reduce((s, b) => s + b.total, 0)).toBe(1000000);
    expect(all[0].items.map((i: any) => i.amount)).toEqual([400000, 50000]);
    expect(all.every((b) => b.kind === "shop_order")).toBe(true);
    expect(((await Payee.findById(all[0].payeeId).lean()) as any)).toMatchObject({ name: "Patil Cement", vendorId });
  });

  it("paid at the receipt: a payment on that bill; a shop payment later goes to the oldest bill of the order", async () => {
    await receipt({ paidNow: 450000 });
    await receipt({ firstReceipt: false, lastReceipt: true, lines: [{ batchId: new Types.ObjectId(), name: "Steel", unit: "kg", qty: 100, ratePaise: 5000, amountPaise: 500000 }] });
    const result = await mirrorPayment({ clientId: COMPANY, orderId, amountPaise: 200000, method: "upi", note: "UPI ref 1", requestId: "shop-1" });
    expect(result).toEqual({ mirrored: 200000, unmirrored: 0 });
    const all = await bills({ orderId });
    expect(all.map((b) => [b.paid, b.status])).toEqual([[450000, "paid"], [200000, "open"]]);
    const last = (await payments()).pop();
    expect(last).toMatchObject({ amount: 200000, method: "upi", note: "UPI ref 1" });
    // more than is billed: only what a bill covers is mirrored
    const over = await mirrorPayment({ clientId: COMPANY, orderId, amountPaise: 900000, method: "cash" });
    expect(over).toEqual({ mirrored: 350000, unmirrored: 550000 });
    expect(await findBillMismatches({ clientId: COMPANY })).toEqual([]);
  });

  it("a receipt sent twice makes the second bill, never changes the first", async () => {
    await receipt({});
    await receipt({});
    expect((await bills({ orderId })).map((b) => b.sourceKey)).toEqual([`order:${orderId}:receipt:1`, `order:${orderId}:receipt:2`]);
  });
});

describe("Contractor payments", () => {
  it("is saved as money paid ahead on the site for the contractor; deleting the contract reverses it", async () => {
    const staffId = new Types.ObjectId();
    const contractId = new Types.ObjectId();
    await seedProject(SITE_A);
    await mongoose.connection.collection("staffs").insertOne({ _id: staffId, firstName: "Ramesh", lastName: "Patil" });
    const paymentId = new Types.ObjectId();
    await mirrorContractorPayment({ projectId: SITE_A, staffId, contractId, paymentId, amount: 12000.5, note: "Advance" });
    const [p] = await payments();
    expect(p).toMatchObject({ amount: 1200050, note: "Advance" });
    expect(String(p.advanceProjectId)).toBe(SITE_A);
    const payee = (await Payee.findById(p.payeeId).lean()) as any;
    expect(payee).toMatchObject({ type: "contractor", name: "Ramesh Patil" });
    expect(String(payee.staffId)).toBe(String(staffId));
    expect((await balances({ clientId: COMPANY })).total.advance).toBe(1200050);

    // same payment mirrored again changes nothing
    await mirrorContractorPayment({ projectId: SITE_A, staffId, contractId, paymentId, amount: 12000.5 });
    expect(await payments()).toHaveLength(1);

    await mirrorContractDeleted(SITE_A, contractId);
    expect(await payments()).toHaveLength(2);
    expect((await balances({ clientId: COMPANY })).total.advance).toBe(0);
  });
});
