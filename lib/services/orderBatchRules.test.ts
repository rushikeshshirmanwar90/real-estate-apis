/* eslint-disable @typescript-eslint/no-explicit-any -- stored documents and route answers */
// Batches that came from a shop order (Step 3A, R3 points 1 and 2): they carry
// the order's id, set only by the server; they are never deleted, merged into,
// added to, or re-priced; and stock moved away from them doesn't carry the id.
// Batches received before the marker existed are found through the order.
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
jest.mock("@/lib/services/orderNotifications", () => ({ notifyOrderEvent: jest.fn() }));
jest.mock("@/lib/services/vendorLinks", () => ({
  ...jest.requireActual("@/lib/services/vendorLinks"),
  recordReceivedOrder: jest.fn(async () => undefined),
}));

import mongoose, { Types } from "mongoose";
import { GET as listMaterial, POST as purchase, PATCH as edit, DELETE as remove } from "@/app/api/(Xsite)/material/route";
import { POST as addStock } from "@/app/api/(Xsite)/material/add-stock/route";
import { POST as transfer } from "@/app/api/(Xsite)/material/transfer/route";
import { POST as useOne } from "@/app/api/(Xsite)/material-usage/route";
import { POST as useMany } from "@/app/api/material-usage-batch/route";
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import { COMPANY, SITE_A, SITE_B, cacheStore, call, readProject, seedProject } from "@/lib/testing/materialHarness";
import { ORDER_1, orderBatches, receiveAll, seedOrder, seedVendor } from "@/lib/testing/orderHarness";

jest.setTimeout(60_000);

const SECTION = "64b000000000000000000d01";

beforeAll(async () => {
  for (const level of ["log", "warn", "error", "info"] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  await startTestDatabase();
});
afterAll(stopTestDatabase);

/** Cement 10 bags at ₹1,000: received with or without payment info */
const receiveCement = async (payment?: { paymentStatus?: "full" | "partial" | "unpaid"; amountPaid?: number }) => {
  await seedOrder({ id: ORDER_1, orderNo: "VND-0001-000001", lines: [{ name: "Cement", unit: "bags", qty: 10, price: 100000 }] });
  const received = await receiveAll(ORDER_1, payment ?? {});
  expect(received.ok).toBe(true);
  return (await orderBatches(ORDER_1)).Cement;
};
const cementId = async () => String((await orderBatches(ORDER_1)).Cement._id);
/** As if received before markers existed */
const dropMarkers = () =>
  mongoose.connection.collection("projects").updateOne({ _id: new Types.ObjectId(SITE_A) }, { $unset: { "MaterialAvailable.$[].orderId": "" } });
const cementOnA = async () => (await readProject(SITE_A)).MaterialAvailable.filter((m: any) => m.name === "Cement");
const listNames = async (includeUsedUp: boolean) => {
  const q = `projectId=${SITE_A}&clientId=${COMPANY}&page=1&limit=100${includeUsedUp ? "&includeUsedUp=1" : ""}`;
  return ((await call(listMaterial, "GET", `/api/material?${q}`)).body.MaterialAvailable ?? []).map((m: any) => `${m.name}:${m.qnt}`);
};

beforeEach(async () => {
  cacheStore.clear();
  await clearTestDatabase();
  await seedProject(SITE_A);
  await seedProject(SITE_B);
  await seedVendor();
});

describe("the order marker", () => {
  it("receiving marks each batch with its order", async () => {
    const cement = await receiveCement({ paymentStatus: "unpaid" });
    expect(String(cement.orderId)).toBe(ORDER_1);
  });

  it("is never taken from a request", async () => {
    const res = await call(purchase, "POST", "/api/material", [
      { projectId: SITE_A, materialName: "Sand", unit: "brass", qnt: 2, perUnitCost: 5000, orderId: ORDER_1, mergeIfExists: false },
    ]);
    expect(res.status).toBe(200);
    const sand = (await readProject(SITE_A)).MaterialAvailable.find((m: any) => m.name === "Sand");
    expect(sand.orderId).toBeUndefined();
  });

  it("stock moved to another site doesn't carry it", async () => {
    await receiveCement({ paymentStatus: "unpaid" });
    const moved = await call(transfer, "POST", "/api/material/transfer", {
      fromProjectId: SITE_A, toProjectId: SITE_B, materialName: "Cement", unit: "bags", variantId: await cementId(), quantity: 4, specs: {}, clientId: COMPANY,
    });
    expect(moved.status).toBe(200);
    const atB = (await readProject(SITE_B)).MaterialAvailable;
    expect(atB).toHaveLength(1);
    expect(atB[0].orderId).toBeUndefined();
  });
});

describe.each([
  ["with the marker", false],
  ["received before the marker existed", true],
])("an order batch %s", (_label, unmarked) => {
  const setUp = async (payment?: { paymentStatus?: "full" | "partial" | "unpaid"; amountPaid?: number }) => {
    await receiveCement(payment);
    if (unmarked) {
      await dropMarkers();
      expect((await cementOnA())[0].orderId).toBeUndefined();
    }
  };

  it("received without payment info and used up stays at 0, shown to no app", async () => {
    await setUp();
    expect((await call(useOne, "POST", "/api/material-usage", { projectId: SITE_A, materialId: await cementId(), qnt: 10, sectionId: SECTION })).status).toBe(200);
    expect(await cementOnA()).toMatchObject([{ qnt: 0 }]);
    expect(await listNames(false)).toEqual([]);
    expect(await listNames(true)).toEqual([]);
  });

  it("used up through the batch usage screen stays at 0", async () => {
    await setUp();
    const used = await call(useMany, "POST", "/api/material-usage-batch", {
      projectId: SITE_A, clientId: COMPANY, sectionId: SECTION, materialUsages: [{ materialId: await cementId(), quantity: 10 }], user: { userId: "u1", fullName: "Site Engineer" },
    });
    expect(used.status).toBe(200);
    expect(await cementOnA()).toMatchObject([{ qnt: 0 }]);
  });

  it("fully paid and used up stays at 0, shown to no app", async () => {
    await setUp({ paymentStatus: "full" });
    await call(useOne, "POST", "/api/material-usage", { projectId: SITE_A, materialId: await cementId(), qnt: 10, sectionId: SECTION });
    expect(await cementOnA()).toMatchObject([{ qnt: 0, paymentStatus: "full" }]);
    expect(await listNames(true)).toEqual([]);
  });

  it("moved out entirely stays at 0 on its site", async () => {
    await setUp();
    const moved = await call(transfer, "POST", "/api/material/transfer", {
      fromProjectId: SITE_A, toProjectId: SITE_B, materialName: "Cement", unit: "bags", variantId: await cementId(), quantity: 10, specs: {}, clientId: COMPANY,
    });
    expect(moved.status).toBe(200);
    expect(await cementOnA()).toMatchObject([{ qnt: 0 }]);
  });

  it("can't be deleted; the answer names the order", async () => {
    await setUp({ paymentStatus: "full" });
    const res = await call(remove, "DELETE", `/api/material?projectId=${SITE_A}&materialId=${await cementId()}`);
    expect(res.status).toBe(409);
    expect(res.body.message).toContain("VND-0001-000001");
    expect(await cementOnA()).toHaveLength(1);
  });

  it("a matching purchase becomes a new batch instead of merging", async () => {
    await setUp({ paymentStatus: "full" });
    const res = await call(purchase, "POST", "/api/material", [
      { projectId: SITE_A, materialName: "Cement", unit: "bags", specs: {}, qnt: 5, perUnitCost: 1000, contractor_name: "Shree Traders", paymentStatus: "full", amountPaid: 5000 },
    ]);
    expect(res.status).toBe(200);
    expect(res.body.results[0]).toMatchObject({ success: true });
    const list = await cementOnA();
    expect(list.map((m: any) => m.qnt).sort()).toEqual([10, 5]);
  });

  it("add-stock into it is refused, naming the order", async () => {
    await setUp({ paymentStatus: "full" });
    const res = await call(addStock, "POST", "/api/material/add-stock", {
      materialId: await cementId(), clientId: COMPANY, quantity: 5, perUnitCost: 1000, contractor_name: "Shree Traders",
    });
    expect(res.status).toBe(409);
    expect(res.body.error).toContain("VND-0001-000001");
    expect(await cementOnA()).toMatchObject([{ qnt: 10 }]);
  });

  it("its quantity and price can't be edited; its name can", async () => {
    await setUp({ paymentStatus: "full" });
    const id = await cementId();
    const qty = await call(edit, "PATCH", `/api/material?projectId=${SITE_A}&materialId=${id}`, { qnt: 12 });
    expect(qty.status).toBe(409);
    expect(qty.body.message).toContain("VND-0001-000001");
    const price = await call(edit, "PATCH", `/api/material?projectId=${SITE_A}&materialId=${id}`, { perUnitCost: 900 });
    expect(price.status).toBe(409);
    const name = await call(edit, "PATCH", `/api/material?projectId=${SITE_A}&materialId=${id}`, { name: "Cement OPC" });
    expect(name.status).toBe(200);
    expect(await cementOnA()).toEqual([]);
    expect((await readProject(SITE_A)).MaterialAvailable[0]).toMatchObject({ name: "Cement OPC", qnt: 10, totalCost: 10000 });
  });
});
