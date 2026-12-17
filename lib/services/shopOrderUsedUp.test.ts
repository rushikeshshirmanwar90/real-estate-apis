/* eslint-disable @typescript-eslint/no-explicit-any -- stored documents and route answers */
// A shop order's material, received on credit and then fully used (Step 3A):
// the batch stays at 0 while money is due, payments still reach it and the
// order from both sides, and old apps don't see it. Real routes and a real
// (in-memory) database; only notifications and the auth lookups are stubbed.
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
jest.mock("@/lib/services/pushNotificationService", () => ({
  PushNotificationService: {
    sendToUsers: jest.fn(async () => ({ success: true, messagesSent: 1, errors: [] })),
    sendToClientAdmins: jest.fn(async () => ({ success: true, messagesSent: 1, errors: [] })),
  },
}));
jest.mock("@/lib/services/orderNotifications", () => ({ notifyOrderEvent: jest.fn() }));
jest.mock("@/lib/services/vendorLinks", () => ({
  ...jest.requireActual("@/lib/services/vendorLinks"),
  recordReceivedOrder: jest.fn(async () => undefined),
}));

import mongoose, { Types } from "mongoose";
import { NextRequest } from "next/server";
import { receiveOrder } from "./orderReceive";
import { recordSupplierPayment } from "./vendorPayments";
import { MaterialOrder } from "@/lib/models/Xsite/MaterialOrder";
import { GET as listMaterial } from "@/app/api/(Xsite)/material/route";
import { POST as pay } from "@/app/api/(Xsite)/material/payment/route";
import { POST as useStock } from "@/app/api/(Xsite)/material-usage/route";
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import { COMPANY, OWNER_LOGIN, SITE_A, call, cacheStore, ownerSession, readProject, seedProject } from "@/lib/testing/materialHarness";

jest.setTimeout(60_000);

const VENDOR = "64b000000000000000000f51";
const ORDER = "64b000000000000000000f52";
const PRODUCT = "64b000000000000000000f53";

const builderRequest = () =>
  new NextRequest("http://localhost/api/orders/receive", { method: "POST", headers: { authorization: "Bearer test" } });

const readOrder = () => mongoose.connection.collection("materialorders").findOne({ _id: new Types.ObjectId(ORDER) });
const batchFromOrder = async () => {
  const order: any = await readOrder();
  const id = String(order.materialBatchIds[0]);
  return (await readProject(SITE_A)).MaterialAvailable.find((m: any) => String(m._id) === id);
};
const listNames = async (includeUsedUp: boolean) => {
  const q = `projectId=${SITE_A}&clientId=${COMPANY}&page=1&limit=100${includeUsedUp ? "&includeUsedUp=1" : ""}`;
  return ((await call(listMaterial, "GET", `/api/material?${q}`)).body.MaterialAvailable ?? []).map((m: any) => `${m.name}:${m.qnt}`);
};

beforeAll(async () => {
  for (const level of ["log", "warn", "error", "info"] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  await startTestDatabase();
});
afterAll(stopTestDatabase);

/** 10 bags at ₹350 (no GST, no delivery): ₹3,500, received on credit and then all used */
beforeEach(async () => {
  cacheStore.clear();
  await clearTestDatabase();
  await seedProject(SITE_A);
  await mongoose.connection.collection("vendors").insertOne({ _id: new Types.ObjectId(VENDOR), shopName: "Shree Traders" });
  await mongoose.connection.collection("materialorders").insertOne({
    _id: new Types.ObjectId(ORDER),
    orderNo: "VND-0001-000001",
    clientId: new Types.ObjectId(COMPANY),
    projectId: new Types.ObjectId(SITE_A),
    vendorId: new Types.ObjectId(VENDOR),
    items: [{ productId: new Types.ObjectId(PRODUCT), name: "Cement", unit: "bags", specs: {}, qty: 10, priceAtOrder: 35000, gstRate: 0, qtyDelivered: 0 }],
    status: "dispatched",
    fulfilment: "delivery",
    deliveryAddress: { line: "Plot 4", city: "Pune", state: "MH" },
    totals: { subtotal: 350000, gst: 0, delivery: 0, grand: 350000 },
    payment: { status: "unpaid", amountPaid: 0, history: [] },
    timeline: [],
    materialActivityIds: [],
    placedBy: new Types.ObjectId(OWNER_LOGIN),
  });

  const order = (await MaterialOrder.findById(ORDER).lean()) as any;
  const received = await receiveOrder({
    session: ownerSession as any,
    order,
    body: { items: [{ productId: PRODUCT, qtyReceived: 10 }], paymentStatus: "unpaid", commitmentDate: "2026-12-30" },
    req: builderRequest(),
  });
  expect(received.ok).toBe(true);
  const batch = await batchFromOrder();
  expect(batch).toMatchObject({ qnt: 10, totalCost: 3500, paymentStatus: "unpaid", contractor_name: "Shree Traders" });

  const used = await call(useStock, "POST", "/api/material-usage", {
    projectId: SITE_A, materialId: String(batch._id), qnt: 10, sectionId: "64b000000000000000000d01",
  });
  expect(used.status).toBe(200);
});

it("receiving on credit and using it all keeps the batch at 0, hidden from old apps", async () => {
  expect(await batchFromOrder()).toMatchObject({ qnt: 0, totalCost: 3500, amountPaid: 0, paymentStatus: "unpaid" });
  expect(await listNames(false)).toEqual([]);
  expect(await listNames(true)).toEqual(["Cement:0"]);
});

it("a payment on the site's material page reaches the used-up batch and the shop order", async () => {
  const paid = await call(pay, "POST", "/api/material/payment", {
    projectId: SITE_A, clientId: COMPANY, materialIds: [String((await batchFromOrder())._id)], amountPaid: 2000,
  });
  expect(paid.status).toBe(200);
  expect(await batchFromOrder()).toMatchObject({ amountPaid: 2000, paymentStatus: "partial" });
  expect(await readOrder()).toMatchObject({ payment: expect.objectContaining({ amountPaid: 200000, status: "partial" }) });
});

it("a payment from the shop's account page reaches the used-up batch too, once", async () => {
  const result = await recordSupplierPayment({
    clientId: COMPANY, vendorId: VENDOR, amount: 3500, method: "upi", byName: "Owner", req: builderRequest(),
  });
  expect(result).toMatchObject({ ok: true, total: 350000, warnings: [] });
  expect(await batchFromOrder()).toMatchObject({ qnt: 0, amountPaid: 3500, paymentStatus: "full" });
  const order: any = await readOrder();
  expect(order.payment).toMatchObject({ amountPaid: 350000, status: "paid" });
  expect(order.payment.history).toHaveLength(1);
});

it("a fully paid order closes the promises on its batches, even when the site copy can't reach them (Step 5)", async () => {
  const batch = await batchFromOrder();
  const commitments = mongoose.connection.collection("paymentcommitments");
  expect(await commitments.findOne({ entityId: batch._id })).toMatchObject({ status: "pending" });
  // Old data: the batch was lost from the site (problem 1), so the copy can't close its promise
  await mongoose.connection.collection("projects").updateOne(
    { _id: new Types.ObjectId(SITE_A) },
    { $pull: { MaterialAvailable: { _id: batch._id } } } as any
  );

  const result = await recordSupplierPayment({
    clientId: COMPANY, vendorId: VENDOR, amount: 3500, method: "upi", byName: "Owner", req: builderRequest(),
  });
  expect(result).toMatchObject({ ok: true });
  expect(await commitments.findOne({ entityId: batch._id })).toMatchObject({ status: "resolved", resolvedReason: "paid_full" });
});

it("a part payment on the order leaves its promises open", async () => {
  const batch = await batchFromOrder();
  await mongoose.connection.collection("projects").updateOne(
    { _id: new Types.ObjectId(SITE_A) },
    { $pull: { MaterialAvailable: { _id: batch._id } } } as any
  );
  await recordSupplierPayment({ clientId: COMPANY, vendorId: VENDOR, amount: 1000, method: "upi", byName: "Owner", req: builderRequest() });
  expect(await mongoose.connection.collection("paymentcommitments").findOne({ entityId: batch._id })).toMatchObject({ status: "pending" });
});

// Item 6: a shop order with GST goes through the purchase check (paise rounding on both sides)
describe("receiving a shop order with 18% GST", () => {
  const ORDER_GST = "64b000000000000000000f55";
  const PRODUCT_GST = "64b000000000000000000f56";
  const PRODUCT_GST_2 = "64b000000000000000000f57";
  const receiveGst = async (body: Record<string, unknown>) => {
    await mongoose.connection.collection("materialorders").insertOne({
      _id: new Types.ObjectId(ORDER_GST),
      orderNo: "VND-0001-000002",
      clientId: new Types.ObjectId(COMPANY),
      projectId: new Types.ObjectId(SITE_A),
      vendorId: new Types.ObjectId(VENDOR),
      items: [
        // ₹296.61 + 18% = ₹350.00 (rounded to the paisa); ₹41.27 + 18% = ₹48.70
        { productId: new Types.ObjectId(PRODUCT_GST), name: "Tiles", unit: "box", specs: {}, qty: 7, priceAtOrder: 29661, gstRate: 18, qtyDelivered: 0 },
        { productId: new Types.ObjectId(PRODUCT_GST_2), name: "Grout", unit: "kg", specs: {}, qty: 3, priceAtOrder: 4127, gstRate: 18, qtyDelivered: 0 },
      ],
      status: "dispatched",
      fulfilment: "delivery",
      deliveryAddress: { line: "Plot 4", city: "Pune", state: "MH" },
      totals: { subtotal: 220008, gst: 39600, delivery: 0, grand: 259610 },
      payment: { status: "unpaid", amountPaid: 0, history: [] },
      timeline: [],
      materialActivityIds: [],
      placedBy: new Types.ObjectId(OWNER_LOGIN),
    });
    const order = (await MaterialOrder.findById(ORDER_GST).lean()) as any;
    return receiveOrder({
      session: ownerSession as any,
      order,
      body: { items: [{ productId: PRODUCT_GST, qtyReceived: 7 }, { productId: PRODUCT_GST_2, qtyReceived: 3 }], ...body },
      req: builderRequest(),
    });
  };
  const batches = async () =>
    (await readProject(SITE_A)).MaterialAvailable.filter((m: any) => ["Tiles", "Grout"].includes(m.name));

  it("paid in full: both batches saved as fully paid", async () => {
    expect(await receiveGst({ paymentStatus: "full" })).toMatchObject({ ok: true });
    expect((await batches()).map((m: any) => m.paymentStatus)).toEqual(["full", "full"]);
  });

  it("paid all but one paisa: saved, nothing paid twice", async () => {
    const total = 7 * 350 + 3 * 48.7;
    expect(await receiveGst({ paymentStatus: "partial", amountPaid: Math.round((total - 0.01) * 100) / 100, commitmentDate: "2026-12-30" })).toMatchObject({ ok: true });
    const saved = await batches();
    expect(saved).toHaveLength(2);
    const due = saved.reduce((s: number, m: any) => s + m.totalCost - m.amountPaid, 0);
    expect(due).toBeCloseTo(0.01, 6);
  });
});
