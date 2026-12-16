/* eslint-disable @typescript-eslint/no-explicit-any -- stored documents and route answers */
// A shop order's payments and its site batches' payments stay the same, from
// either side, in any order, at the same moment, and after a server stop
// (payments-plane.md, Step 3A R3). Real routes and services on a real
// (in-memory) database; only notifications and the auth lookups are stubbed.
//
// In every case: what the vendor was paid matches on both sides apart from the
// delivery charge, and no due is hidden or paid twice.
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
  getProjectAdmins: jest.fn(async () => []),
}));
jest.mock("@/lib/services/pushNotificationService", () => ({
  PushNotificationService: {
    sendToUsers: jest.fn(async () => ({ success: true, messagesSent: 1, errors: [] })),
    sendToClientAdmins: jest.fn(async () => ({ success: true, messagesSent: 1, errors: [] })),
  },
}));
jest.mock("@/lib/services/paymentCommitmentNotifier", () => ({
  sendCommitmentReminder: jest.fn(async () => undefined),
  sendCommitmentOverdue: jest.fn(async () => undefined),
}));
jest.mock("@/lib/services/orderNotifications", () => ({ notifyOrderEvent: jest.fn() }));
jest.mock("@/lib/services/vendorLinks", () => ({
  ...jest.requireActual("@/lib/services/vendorLinks"),
  recordReceivedOrder: jest.fn(async () => undefined),
}));

import mongoose, { Types } from "mongoose";
import { NextRequest } from "next/server";
import { Projects } from "@/lib/models/Project";
import { MaterialOrder } from "@/lib/models/Xsite/MaterialOrder";
import { POST as pay } from "@/app/api/(Xsite)/material/payment/route";
import { POST as useStock } from "@/app/api/(Xsite)/material-usage/route";
import { GET as dailyCheck } from "@/app/api/cron/payment-commitment-check/route";
import { PushNotificationService } from "@/lib/services/pushNotificationService";
import { receiveOrder } from "./orderReceive";
import { recordSupplierPayment } from "./vendorPayments";
import * as lockModule from "./orderLock";
import * as syncModule from "./orderSiteSync";
import { clearTestDatabase, pauseAfterRead, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import { COMPANY, SITE_A, SITE_B, cacheStore, call, ownerSession, readProject, seedProject } from "@/lib/testing/materialHarness";
import {
  ORDER_1,
  ORDER_2,
  VENDOR,
  builderRequest,
  orderBatches,
  paidBothSides,
  readOrder,
  receiveAll,
  seedOrder,
  seedVendor,
} from "@/lib/testing/orderHarness";

jest.setTimeout(60_000);

const SECTION = "64b000000000000000000d01";
const defaultTiming = { ...lockModule.lockTiming };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  for (const level of ["log", "warn", "error", "info"] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  process.env.CRON_SECRET = "test-cron";
  await startTestDatabase();
});
afterAll(stopTestDatabase);

beforeEach(async () => {
  Object.assign(lockModule.lockTiming, defaultTiming);
  jest.clearAllMocks();
  cacheStore.clear();
  await clearTestDatabase();
  await seedProject(SITE_A);
  await seedProject(SITE_B);
  await seedVendor();
});
afterEach(() => jest.restoreAllMocks());

// ─── Helpers ────────────────────────────────────────────────────────────────

const ids = async (orderId: string, ...names: string[]) => {
  const b = await orderBatches(orderId);
  return names.map((n) => String(b[n]._id));
};
const sitePay = async (materialIds: string[], amountPaid: number) =>
  call(pay, "POST", "/api/material/payment", { projectId: SITE_A, clientId: COMPANY, materialIds, amountPaid });
const shopPay = (amount: number, orderId?: string) =>
  recordSupplierPayment({ clientId: COMPANY, vendorId: VENDOR, amount, method: "upi", byName: "Owner", req: builderRequest(), ...(orderId ? { orderId } : {}) }) as Promise<any>;
const useAll = async (materialId: string, qnt: number) =>
  expect((await call(useStock, "POST", "/api/material-usage", { projectId: SITE_A, materialId, qnt, sectionId: SECTION })).status).toBe(200);
const runDailyCheck = async () => {
  const res = await dailyCheck(new NextRequest("http://localhost/api/cron/payment-commitment-check", { headers: { authorization: "Bearer test-cron" } }));
  expect(res.status).toBe(200);
  return (await res.json()).data;
};
/** As before Step 3A: a used-up batch was deleted from the site */
const deleteBatchLikeBefore = (batchId: string) =>
  mongoose.connection.collection("projects").updateOne({ _id: new Types.ObjectId(SITE_A) }, { $pull: { MaterialAvailable: { _id: new Types.ObjectId(batchId) } } } as any);
/** The order side of a shop payment, as if the server stopped before its copy */
const orderPaidOnlyOnOrder = async (orderId: string, paise: number) =>
  mongoose.connection.collection("materialorders").updateOne(
    { _id: new Types.ObjectId(orderId) },
    { $inc: { "payment.amountPaid": paise }, $set: { "payment.status": "partial" }, $push: { "payment.history": { amount: paise, method: "upi", at: new Date(), byName: "Owner" } } } as any
  );

/** Cement 10 bags at ₹1,000 and sand 5 brass at ₹1,000: ₹15,000, received on credit */
const cementAndSand = async (orderId = ORDER_1, orderNo = "VND-0001-000001") => {
  await seedOrder({
    id: orderId,
    orderNo,
    lines: [
      { name: "Cement", unit: "bags", qty: 10, price: 100000 },
      { name: "Sand", unit: "brass", qty: 5, price: 100000 },
    ],
  });
  expect((await receiveAll(orderId)).ok).toBe(true);
};

// ─── The cement and sand example ───────────────────────────────────────────

describe("cement paid and used up, then the sand paid", () => {
  beforeEach(async () => {
    await cementAndSand();
    const [cement] = await ids(ORDER_1, "Cement");
    expect((await sitePay([cement], 10000)).status).toBe(200);
    await useAll(cement, 10);
    expect((await orderBatches(ORDER_1)).Cement).toMatchObject({ qnt: 0, paymentStatus: "full" }); // kept, not deleted
    expect(await paidBothSides(ORDER_1)).toEqual({ order: 10000, site: 10000 });
  });

  it("from the site: the sand's payment reaches the order", async () => {
    const [sand] = await ids(ORDER_1, "Sand");
    expect((await sitePay([sand], 5000)).status).toBe(200);
    expect(await paidBothSides(ORDER_1)).toEqual({ order: 15000, site: 15000 });
    expect((await readOrder(ORDER_1)).payment.status).toBe("paid");
  });

  it("from the shop: the sand is marked paid, the cement isn't paid again", async () => {
    expect(await shopPay(5000)).toMatchObject({ ok: true, warnings: [] });
    const b = await orderBatches(ORDER_1);
    expect(b.Cement).toMatchObject({ amountPaid: 10000 });
    expect(b.Sand).toMatchObject({ amountPaid: 5000, paymentStatus: "full" });
    expect(await paidBothSides(ORDER_1)).toEqual({ order: 15000, site: 15000 });
  });
});

describe("an old order whose cement batch was deleted before Step 3A", () => {
  beforeEach(async () => {
    await cementAndSand();
    const [cement] = await ids(ORDER_1, "Cement");
    expect((await sitePay([cement], 10000)).status).toBe(200);
    await deleteBatchLikeBefore(cement);
  });

  it("a site payment on the sand reaches the order with exactly its amount, once", async () => {
    const [sand] = await ids(ORDER_1, "Sand");
    const res = await sitePay([sand], 5000);
    expect(res.status).toBe(200);
    expect(res.body.data.warnings).toEqual([expect.stringContaining("Order VND-0001-000001 no longer matches Site A's material")]);
    const order = await readOrder(ORDER_1);
    expect(order.payment).toMatchObject({ amountPaid: 1500000, status: "paid" });
    expect(order.payment.history.filter((h: any) => h.ref)).toHaveLength(2);
    expect(order.siteMismatch.reason).toContain("1 of its batches is no longer on the site");
  });

  it("a shop payment is saved on the order only, with a warning; the sand is not guessed at", async () => {
    const res = await shopPay(3000);
    expect(res.ok).toBe(true);
    expect(res.warnings).toEqual([expect.stringContaining("Order VND-0001-000001 no longer matches Site A's material")]);
    expect((await readOrder(ORDER_1)).payment.amountPaid).toBe(1300000);
    expect((await orderBatches(ORDER_1)).Sand).toMatchObject({ amountPaid: 0, paymentStatus: "unpaid" });
  });

  it("a site payment above what the order still owes is refused, showing that amount", async () => {
    await shopPay(3000); // the order now owes ₹2,000; the site still shows ₹5,000 on the sand
    const [sand] = await ids(ORDER_1, "Sand");
    const tooMuch = await sitePay([sand], 5000);
    expect(tooMuch.status).toBe(400);
    expect(tooMuch.body.error).toBe("Order VND-0001-000001 still owes Shree Traders only ₹2,000. Enter that amount or less.");
    expect((await orderBatches(ORDER_1)).Sand.amountPaid).toBe(0);

    expect((await sitePay([sand], 2000)).status).toBe(200);
    expect((await readOrder(ORDER_1)).payment).toMatchObject({ amountPaid: 1500000, status: "paid" });
    const nothingLeft = await sitePay([sand], 100);
    expect(nothingLeft.status).toBe(400);
    expect(nothingLeft.body.error).toBe("Order VND-0001-000001 is already paid in full to Shree Traders.");
  });
});

// ─── Delivery charge and GST ───────────────────────────────────────────────

it("an order with a delivery charge and GST, paid in parts from both sides", async () => {
  // Cement 10 × ₹1,000 + 18% = ₹11,800; sand 5 × ₹1,000 + 18% = ₹5,900; delivery ₹500: ₹18,200
  await seedOrder({
    id: ORDER_1,
    orderNo: "VND-0001-000001",
    delivery: 50000,
    lines: [
      { name: "Cement", unit: "bags", qty: 10, price: 100000, gstRate: 18 },
      { name: "Sand", unit: "brass", qty: 5, price: 100000, gstRate: 18 },
    ],
  });
  expect((await receiveAll(ORDER_1)).ok).toBe(true);
  const [cement, sand] = await ids(ORDER_1, "Cement", "Sand");

  expect((await sitePay([cement], 3000)).status).toBe(200);
  expect(await paidBothSides(ORDER_1)).toEqual({ order: 3000, site: 3000 });
  expect((await shopPay(5000)).warnings).toEqual([]);
  expect(await paidBothSides(ORDER_1)).toEqual({ order: 8000, site: 8000 });
  expect((await sitePay([sand], 2000)).status).toBe(200);
  expect(await paidBothSides(ORDER_1)).toEqual({ order: 10000, site: 10000 });

  // The rest: the goods are paid on the site; the ₹500 delivery charge only on the order
  expect((await shopPay(8200)).warnings).toEqual([]);
  expect(await paidBothSides(ORDER_1)).toEqual({ order: 18200, site: 17700 });
  const b = await orderBatches(ORDER_1);
  expect(b.Cement).toMatchObject({ amountPaid: 11800, paymentStatus: "full" });
  expect(b.Sand).toMatchObject({ amountPaid: 5900, paymentStatus: "full" });
  expect((await readOrder(ORDER_1)).payment.status).toBe("paid");
  expect((await sitePay([cement, sand], 100)).status).toBe(400);
});

// ─── The copy ──────────────────────────────────────────────────────────────

describe("the copy from the order to the site", () => {
  beforeEach(cementAndSand);

  it("runs at the start of a site payment, and the answer says so", async () => {
    await orderPaidOnlyOnOrder(ORDER_1, 400000); // the server stopped after saving a ₹4,000 shop payment
    const [cement] = await ids(ORDER_1, "Cement");
    const res = await sitePay([cement], 1000);
    expect(res.status).toBe(200);
    expect(res.body.message).toContain("₹4,000 already paid through the shop account was added to this material first.");
    expect(await paidBothSides(ORDER_1)).toEqual({ order: 5000, site: 5000 });
  });

  it("refuses a site payment when the shop account already paid it all", async () => {
    await orderPaidOnlyOnOrder(ORDER_1, 1000000);
    const [cement] = await ids(ORDER_1, "Cement");
    const res = await sitePay([cement], 1000);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Already paid to Shree Traders through the shop account.");
    expect(await paidBothSides(ORDER_1)).toEqual({ order: 10000, site: 10000 });
  });

  it("runs once a day and tells the owner; running it twice changes nothing", async () => {
    await orderPaidOnlyOnOrder(ORDER_1, 400000);
    const first = await runDailyCheck();
    expect(first.orderSync).toMatchObject({ checked: 1, changed: 1 });
    expect(await paidBothSides(ORDER_1)).toEqual({ order: 4000, site: 4000 });
    expect(PushNotificationService.sendToClientAdmins).toHaveBeenCalledWith(
      COMPANY,
      "Shop payments brought in line",
      "₹4,000 paid on order VND-0001-000001 through the shop account is now shown on Site A's Cement.",
      expect.any(Object)
    );

    const site = await readProject(SITE_A);
    const order = await readOrder(ORDER_1);
    (PushNotificationService.sendToClientAdmins as jest.Mock).mockClear();
    expect((await runDailyCheck()).orderSync).toMatchObject({ checked: 1, changed: 0 });
    expect(await readProject(SITE_A)).toEqual(site);
    expect(await readOrder(ORDER_1)).toEqual(order);
    expect(PushNotificationService.sendToClientAdmins).not.toHaveBeenCalled();
  });

  it("the material list (a GET) never writes", async () => {
    await orderPaidOnlyOnOrder(ORDER_1, 400000);
    const { GET: list } = await import("@/app/api/(Xsite)/material/route");
    await call(list, "GET", `/api/material?projectId=${SITE_A}&clientId=${COMPANY}&page=1&limit=100&includeUsedUp=1`);
    expect(await paidBothSides(ORDER_1)).toEqual({ order: 4000, site: 0 });
  });

  it("closes the promise of a batch it pays in full, and refreshes the other's amount", async () => {
    const [cement, sand] = await ids(ORDER_1, "Cement", "Sand");
    const promises = mongoose.connection.collection("paymentcommitments");
    expect(await promises.countDocuments({ entityId: { $in: [cement, sand].map((id) => new Types.ObjectId(id)) }, status: "pending" })).toBe(2);
    expect((await shopPay(12000)).warnings).toEqual([]);
    const byBatch = async (id: string) => promises.findOne({ entityId: new Types.ObjectId(id) });
    expect(await byBatch(cement)).toMatchObject({ status: "resolved", resolvedReason: "paid_full" });
    expect(await byBatch(sand)).toMatchObject({ status: "pending", amountDue: 3000 });
  });
});

// ─── Retry and warnings (R3 parts 1 and 2) ─────────────────────────────────

describe("when the copy can't update the site", () => {
  beforeEach(cementAndSand);
  const conflict = { acknowledged: true, matchedCount: 0, modifiedCount: 0, upsertedCount: 0, upsertedId: null } as any;
  const warning = "₹4,000 was saved on order VND-0001-000001, but Site A's material still shows it as due. Don't pay it again on the site: it will be corrected on the next payment there, or overnight.";

  it("retries: two conflicts and then saved, with no warning", async () => {
    const real = Projects.updateOne.bind(Projects);
    jest.spyOn(Projects, "updateOne").mockResolvedValueOnce(conflict).mockResolvedValueOnce(conflict).mockImplementation(real as any);
    expect(await shopPay(4000)).toMatchObject({ ok: true, warnings: [] });
    expect(await paidBothSides(ORDER_1)).toEqual({ order: 4000, site: 4000 });
  });

  it.each([
    ["it keeps conflicting", () => jest.spyOn(Projects, "updateOne").mockResolvedValue(conflict)],
    ["the database fails", () => jest.spyOn(Projects, "updateOne").mockRejectedValue(new Error("db down"))],
  ])("%s: the payment is saved on the order and the user is warned", async (_label, breakIt) => {
    breakIt();
    const res = await shopPay(4000);
    expect(res).toMatchObject({ ok: true, warnings: [warning] });
    jest.restoreAllMocks();
    expect(await paidBothSides(ORDER_1)).toEqual({ order: 4000, site: 0 });
    expect((await readOrder(ORDER_1)).paymentLock).toBeUndefined(); // released after the error

    // and the next site payment can't pay those ₹4,000 again
    const [cement] = await ids(ORDER_1, "Cement");
    expect((await sitePay([cement], 1000)).status).toBe(200);
    expect(await paidBothSides(ORDER_1)).toEqual({ order: 5000, site: 5000 });
  });
});

// ─── The same moment ───────────────────────────────────────────────────────

it("a shop payment and site payments at the same moment are all counted once", async () => {
  await cementAndSand();
  const [cement, sand] = await ids(ORDER_1, "Cement", "Sand");
  const [a, b, c] = await Promise.all([shopPay(4000), sitePay([cement], 3000), sitePay([sand], 2000)]);
  expect(a).toMatchObject({ ok: true, warnings: [] });
  expect([b.status, c.status]).toEqual([200, 200]);
  expect(await paidBothSides(ORDER_1)).toEqual({ order: 9000, site: 9000 });
});

it("receiving the rest of an order and paying for the first part at the same moment are both counted", async () => {
  await seedOrder({
    id: ORDER_1,
    orderNo: "VND-0001-000001",
    lines: [
      { name: "Cement", unit: "bags", qty: 10, price: 100000 },
      { name: "Sand", unit: "brass", qty: 5, price: 100000 },
    ],
  });
  expect((await receiveAll(ORDER_1, { paymentStatus: "unpaid" }, ["Cement"])).ok).toBe(true);
  await mongoose.connection.collection("materialorders").updateOne({ _id: new Types.ObjectId(ORDER_1) }, { $set: { status: "dispatched" } }); // the shop sends the rest
  const [cement] = await ids(ORDER_1, "Cement");

  const [received, paid] = await Promise.all([receiveAll(ORDER_1, { paymentStatus: "partial", amountPaid: 1000 }, ["Sand"]), sitePay([cement], 2000)]);
  expect(received.ok).toBe(true);
  expect(paid.status).toBe(200);
  expect(await paidBothSides(ORDER_1)).toEqual({ order: 3000, site: 3000 });
  expect((await orderBatches(ORDER_1)).Sand.amountPaid).toBe(1000);
  expect((await readOrder(ORDER_1)).payment.history.map((h: any) => h.amount).sort()).toEqual([100000, 200000]);
});

// ─── Locks ─────────────────────────────────────────────────────────────────

describe("the order's payment lock", () => {
  beforeEach(cementAndSand);

  it("a busy order answers 409 after a short wait, and the lock is released only by its holder", async () => {
    lockModule.lockTiming.waitMs = 200;
    await mongoose.connection.collection("materialorders").updateOne(
      { _id: new Types.ObjectId(ORDER_1) },
      { $set: { paymentLock: { token: "someone-else", until: new Date(Date.now() + 60_000) } } }
    );
    expect(await shopPay(1000)).toMatchObject({ ok: false, status: 409, message: "Someone is recording a payment for this order. Try again in a moment." });
    const [cement] = await ids(ORDER_1, "Cement");
    expect((await sitePay([cement], 1000)).status).toBe(409);
    expect((await readOrder(ORDER_1)).paymentLock.token).toBe("someone-else");
    expect(await paidBothSides(ORDER_1)).toEqual({ order: 0, site: 0 });
  });

  it("an expired lock: the old request can't overwrite what was saved after it", async () => {
    lockModule.lockTiming.lockMs = 300;
    const [cement] = await ids(ORDER_1, "Cement");
    // The site payment stops right after reading the batches, holding the lock
    const paused = pauseAfterRead("Projects", 3);
    const slow = sitePay([cement], 3000);
    await paused.reached;
    await sleep(400); // its lock expires
    expect(await shopPay(5000)).toMatchObject({ ok: true, warnings: [] });
    paused.open();
    const res = await slow;
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("This payment took too long and wasn't saved. Check the due and try again.");
    expect(await paidBothSides(ORDER_1)).toEqual({ order: 5000, site: 5000 });
  });

  it("a server stop between the two saves: the next payment finishes it, once", async () => {
    lockModule.lockTiming.lockMs = 300;
    const realAcquire = lockModule.acquireOrderLocks;
    // The stop: the batches are saved, the order isn't, and the lock is never released
    jest.spyOn(lockModule, "acquireOrderLocks").mockImplementationOnce(async (orderIds) => ({ ...(await realAcquire(orderIds)), release: async () => undefined }));
    jest.spyOn(syncModule, "completeSitePayment").mockRejectedValueOnce(new Error("server stopped"));
    const [cement] = await ids(ORDER_1, "Cement");
    expect((await sitePay([cement], 3000)).status).toBe(200);
    expect(await paidBothSides(ORDER_1)).toEqual({ order: 0, site: 3000 });
    expect((await readOrder(ORDER_1)).payment.pending).toHaveLength(1);

    await sleep(400);
    expect(await shopPay(2000)).toMatchObject({ ok: true, warnings: [] });
    const order = await readOrder(ORDER_1);
    expect(order.payment.pending).toEqual([]);
    expect(order.payment.history.map((h: any) => h.amount)).toEqual([300000, 200000]);
    expect(await paidBothSides(ORDER_1)).toEqual({ order: 5000, site: 5000 });

    expect((await runDailyCheck()).orderSync).toMatchObject({ changed: 0 });
    expect(await paidBothSides(ORDER_1)).toEqual({ order: 5000, site: 5000 });
  });

  it("a server stop before the batches were saved: the half-saved payment is dropped", async () => {
    const [cement] = await ids(ORDER_1, "Cement");
    await mongoose.connection.collection("materialorders").updateOne(
      { _id: new Types.ObjectId(ORDER_1) },
      { $set: { "payment.pending": [{ id: "p1", amount: 300000, projectId: new Types.ObjectId(SITE_A), batchIds: [new Types.ObjectId(cement)], at: new Date() }] } }
    );
    await runDailyCheck();
    expect((await readOrder(ORDER_1)).payment).toMatchObject({ amountPaid: 0, pending: [] });
    expect((await orderBatches(ORDER_1)).Cement).toMatchObject({ amountPaid: 0, orderPaymentRef: "void:p1" });
  });
});

// ─── Several orders, and old batches ───────────────────────────────────────

describe("one payment covering two orders", () => {
  beforeEach(async () => {
    await cementAndSand(ORDER_1, "VND-0001-000001");
    await cementAndSand(ORDER_2, "VND-0001-000002");
  });

  it("from the shop, oldest order first; each order matches its own batches", async () => {
    expect(await shopPay(20000)).toMatchObject({ ok: true, warnings: [], applied: [{ amount: 1500000 }, { amount: 500000 }] });
    expect(await paidBothSides(ORDER_1)).toEqual({ order: 15000, site: 15000 });
    expect(await paidBothSides(ORDER_2)).toEqual({ order: 5000, site: 5000 });
  });

  it("from the site over both orders' batches, at the same moment as a shop payment", async () => {
    const [sand2] = await ids(ORDER_2, "Sand");
    const [cement1] = await ids(ORDER_1, "Cement");
    const [site, shop] = await Promise.all([sitePay([sand2, cement1], 12000), shopPay(3000)]);
    expect(site.status).toBe(200);
    expect(shop).toMatchObject({ ok: true, warnings: [] });
    const one = await paidBothSides(ORDER_1);
    const two = await paidBothSides(ORDER_2);
    expect(one.order).toBe(one.site);
    expect(two.order).toBe(two.site);
    expect(one.order + two.order).toBe(15000);
  });
});

it("an order batch without the marker is still found through its order", async () => {
  await cementAndSand();
  await mongoose.connection.collection("projects").updateOne({ _id: new Types.ObjectId(SITE_A) }, { $unset: { "MaterialAvailable.$[].orderId": "" } });
  const [cement] = await ids(ORDER_1, "Cement");
  expect((await sitePay([cement], 3000)).status).toBe(200);
  expect((await readOrder(ORDER_1)).payment.history).toEqual([expect.objectContaining({ amount: 300000, ref: expect.any(String) })]);
  expect(await shopPay(2000)).toMatchObject({ ok: true, warnings: [] });
  expect(await paidBothSides(ORDER_1)).toEqual({ order: 5000, site: 5000 });
  expect((await readOrder(ORDER_1)).siteMismatch).toBeUndefined();
});

it("site payments made before order sync existed reach the order in the daily check", async () => {
  await cementAndSand();
  const [cement] = await ids(ORDER_1, "Cement");
  await mongoose.connection.collection("projects").updateOne(
    { _id: new Types.ObjectId(SITE_A) },
    { $set: { "MaterialAvailable.$[b].amountPaid": 2000, "MaterialAvailable.$[b].paymentStatus": "partial" } },
    { arrayFilters: [{ "b._id": new Types.ObjectId(cement) }] }
  );
  await runDailyCheck();
  expect(await paidBothSides(ORDER_1)).toEqual({ order: 2000, site: 2000 });
  expect(PushNotificationService.sendToClientAdmins).toHaveBeenCalledWith(
    COMPANY,
    "Shop payments brought in line",
    "₹2,000 paid on Site A's material is now shown on order VND-0001-000001.",
    expect.any(Object)
  );
});

// Keeps the receive helper honest: a receipt with the session the app uses
it("receiving with payment details still marks the order and its batches the same", async () => {
  await seedOrder({ id: ORDER_1, orderNo: "VND-0001-000001", delivery: 50000, lines: [{ name: "Cement", unit: "bags", qty: 10, price: 100000 }] });
  const order = (await MaterialOrder.findById(ORDER_1).lean()) as any;
  const res = await receiveOrder({
    session: ownerSession as any,
    order,
    body: { items: [{ productId: String(order.items[0].productId), qtyReceived: 10 }], paymentStatus: "full" },
    req: builderRequest(),
  });
  expect(res.ok).toBe(true);
  expect(await paidBothSides(ORDER_1)).toEqual({ order: 10500, site: 10000 });
  expect((await readOrder(ORDER_1)).paymentLock).toBeUndefined();
});
