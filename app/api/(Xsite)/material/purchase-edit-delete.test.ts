/* eslint-disable @typescript-eslint/no-explicit-any -- route answers */
// Step 3A: buying, editing and deleting stock keep every bill and payment right.
// Problem 3 and D5 (merging), rules A, B, F, G and I.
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
import * as materialRoute from "./route";
import { Projects } from "@/lib/models/Project";
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import { SITE_A, SITE_B, type BatchSeed, cacheStore, call, readBatch, readProject, seedProject } from "@/lib/testing/materialHarness";

jest.setTimeout(60_000);

const { POST: buy, PATCH: edit, DELETE: remove } = materialRoute;
const CEMENT = "64b000000000000000000e01";

const purchase = (extra: Record<string, unknown> = {}) =>
  call(buy, "POST", "/api/material", {
    projectId: SITE_A, materialName: "Cement", unit: "bags", specs: { grade: "OPC 53" }, qnt: 50, perUnitCost: 350, ...extra,
  });
const cementBatches = async () =>
  (await readProject(SITE_A)).MaterialAvailable.filter((m: any) => m.name === "Cement");
const shree = (extra: Partial<BatchSeed> = {}): BatchSeed => ({
  _id: CEMENT, specs: { grade: "OPC 53" }, qnt: 100, perUnitCost: 350, contractor_name: "Shree Traders",
  paymentStatus: "unpaid", amountPaid: 0, ...extra,
});
const editCement = (body: Record<string, unknown>) =>
  call(edit, "PATCH", `/api/material?projectId=${SITE_A}&materialId=${CEMENT}`, body);
const deleteCement = () => call(remove, "DELETE", `/api/material?projectId=${SITE_A}&materialId=${CEMENT}`);

beforeAll(async () => {
  for (const level of ["log", "warn", "error"] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  await startTestDatabase();
});
afterAll(stopTestDatabase);
beforeEach(async () => {
  await clearTestDatabase();
  cacheStore.clear();
});

describe("POST /api/material: which purchases merge", () => {
  it("the same material at the same price from two vendors stays two batches (problem 3)", async () => {
    await seedProject(SITE_A, { batches: [shree()] });
    const res = await purchase({ contractor_name: "Patil Cement" });
    expect(res.body.results[0]).toMatchObject({ success: true, action: "created" });
    expect((await cementBatches()).map((m: any) => m.contractor_name).sort()).toEqual(["Patil Cement", "Shree Traders"]);
  });

  it("the same vendor merges, ignoring capitals and extra spaces", async () => {
    await seedProject(SITE_A, { batches: [shree()] });
    const res = await purchase({ contractor_name: "  shree   traders " });
    expect(res.body.results[0]).toMatchObject({ success: true, action: "merged" });
    expect(await cementBatches()).toHaveLength(1);
    expect(await readBatch(SITE_A, CEMENT)).toMatchObject({ qnt: 150, totalCost: 52500 });
  });

  it("no vendor merges only with no vendor (D5)", async () => {
    await seedProject(SITE_A, { batches: [shree({ contractor_name: undefined })] });
    expect((await purchase({ contractor_name: "Patil Cement" })).body.results[0].action).toBe("created");
    await clearTestDatabase();
    await seedProject(SITE_A, { batches: [shree()] });
    expect((await purchase()).body.results[0].action).toBe("created");
    await clearTestDatabase();
    await seedProject(SITE_A, { batches: [shree({ contractor_name: undefined })] });
    expect((await purchase()).body.results[0].action).toBe("merged");
  });

  it("never merges into a batch at quantity 0", async () => {
    await seedProject(SITE_A, { batches: [shree({ qnt: 0, totalCost: 35000 })] });
    expect((await purchase({ contractor_name: "Shree Traders" })).body.results[0].action).toBe("created");
    expect(await readBatch(SITE_A, CEMENT)).toMatchObject({ qnt: 0, totalCost: 35000 });
  });

  it("never merges into stock that was moved out or moved in (rule B)", async () => {
    await seedProject(SITE_A, { batches: [shree({ qnt: 60, totalCost: 21000, billAmount: 35000 })] });
    expect((await purchase({ contractor_name: "Shree Traders" })).body.results[0].action).toBe("created");
    await clearTestDatabase();
    await seedProject(SITE_A, { batches: [shree({ paymentStatus: undefined, amountPaid: undefined, billAmount: 0 })] });
    expect((await purchase({ contractor_name: "Shree Traders" })).body.results[0].action).toBe("created");
  });

  it("never takes billAmount from the request (rule A)", async () => {
    await seedProject(SITE_A);
    const res = await purchase({ contractor_name: "Shree Traders", billAmount: 1 });
    expect((res.body.results[0].material.billAmount)).toBeUndefined();
    expect((await cementBatches())[0].billAmount).toBeUndefined();
  });

  it("deletes this project's material cache entries instead of rewriting them (rule I)", async () => {
    await seedProject(SITE_A);
    cacheStore.set(`material:${SITE_A}:c:all:createdAt:desc:1:10`, JSON.stringify({ MaterialAvailable: [], pagination: {} }));
    cacheStore.set(`material:${SITE_B}:c:all:createdAt:desc:1:10`, JSON.stringify({ MaterialAvailable: [], pagination: {} }));
    await purchase();
    expect(cacheStore.has(`material:${SITE_A}:c:all:createdAt:desc:1:10`)).toBe(false);
    expect(cacheStore.get(`material:${SITE_B}:c:all:createdAt:desc:1:10`)).toBe(JSON.stringify({ MaterialAvailable: [], pagination: {} }));
  });
});

describe("POST /api/material: one item of a purchase fails", () => {
  it("keeps the saved items, logs their activity, and says which item to add again", async () => {
    await seedProject(SITE_A, { batches: [shree()] });
    await seedProject(SITE_B);
    // Reading Site B fails, like a database error in the middle of the request
    const realFindById = Projects.findById.bind(Projects);
    jest.spyOn(Projects, "findById").mockImplementation(((id: any, ...rest: any[]) => {
      if (String(id) === SITE_B) throw new Error("connection reset");
      return realFindById(id, ...rest);
    }) as any);

    const res = await call(buy, "POST", "/api/material", [
      { projectId: SITE_A, materialName: "Cement", unit: "bags", specs: { grade: "OPC 53" }, qnt: 50, perUnitCost: 350, contractor_name: "Shree Traders" },
      { projectId: SITE_B, materialName: "Sand", unit: "brass", qnt: 2, perUnitCost: 5000 },
      { projectId: SITE_A, materialName: "Steel", unit: "kg", qnt: 100, perUnitCost: 60 },
    ]);
    jest.restoreAllMocks();
    for (const level of ["log", "warn", "error"] as const) jest.spyOn(console, level).mockImplementation(() => undefined);

    // Same shape old apps read: success, and one result per item with its own success
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.results.map((r: any) => r.success)).toEqual([true, false, true]);
    expect(res.body.results[1]).toMatchObject({ saved: false, error: expect.stringContaining("Sand") });
    expect(res.body.results[0]).toMatchObject({ saved: true, action: "merged" });
    expect(res.body).toMatchObject({ savedCount: 2, failedCount: 1, message: "2 of 3 materials were saved. Add only Sand (brass) again." });

    // The two saved items are stored once, and their activity is there
    expect((await readBatch(SITE_A, CEMENT)).qnt).toBe(150);
    const activities = await mongoose.connection.collection("materialactivities").find({ projectId: SITE_A }).toArray();
    expect(activities).toHaveLength(1);
    expect(activities[0].materials.map((m: any) => m.name)).toEqual(["Cement", "Steel"]);
    expect(res.body.activityIds).toEqual([String(activities[0]._id)]);
  });
});

describe("POST /api/material: the paid amount must match the payment status (Step 4, problem 8)", () => {
  const promised = { commitmentDate: "2026-12-30" };
  it.each([
    ["'full' with ₹0", { paymentStatus: "full", amountPaid: 0 }],
    ["'full' with no amount", { paymentStatus: "full" }],
    ["'full' below the cost", { paymentStatus: "full", amountPaid: 17000 }],
    ["'partial' at the cost", { paymentStatus: "partial", amountPaid: 17500, ...promised }],
    ["'partial' above the cost", { paymentStatus: "partial", amountPaid: 20000, ...promised }],
    ["a paid amount above the cost", { paymentStatus: "unpaid", amountPaid: 20000, ...promised }],
    ["a negative paid amount", { paymentStatus: "unpaid", amountPaid: -5, ...promised }],
  ])("refuses %s, and saves nothing", async (_label, payment) => {
    await seedProject(SITE_A);
    const res = await purchase(payment);
    expect(res.body.results?.[0]?.success ?? res.body.success).toBe(false);
    expect(await cementBatches()).toHaveLength(0);
  });

  it.each([
    ["'full' with the cost", { paymentStatus: "full", amountPaid: 17500 }, "full"],
    ["'partial' below the cost", { paymentStatus: "partial", amountPaid: 5000, ...promised }, "partial"],
    ["'unpaid' with ₹0", { paymentStatus: "unpaid", amountPaid: 0, ...promised }, "unpaid"],
  ])("accepts %s", async (_label, payment, status) => {
    await seedProject(SITE_A);
    const res = await purchase(payment);
    expect(res.status).toBeLessThan(300);
    expect(await cementBatches()).toEqual([expect.objectContaining({ paymentStatus: status })]);
  });

  it("still accepts a purchase with no payment details, as old apps send", async () => {
    await seedProject(SITE_A);
    expect((await purchase()).status).toBeLessThan(300);
    expect(await cementBatches()).toHaveLength(1);
  });
});

describe("PATCH /api/material: editing an unused purchase", () => {
  it("works out the payment status again (full, partial or unpaid)", async () => {
    await seedProject(SITE_A, { batches: [shree({ paymentStatus: "full", amountPaid: 35000 })], spent: 35000 });
    expect((await editCement({ perUnitCost: 360 })).status).toBe(200);
    expect(await readBatch(SITE_A, CEMENT)).toMatchObject({ totalCost: 36000, amountPaid: 35000, paymentStatus: "partial" });
    expect((await readProject(SITE_A)).spent).toBe(36000);
  });

  it("updates the promise amount, and closes it once fully paid", async () => {
    await seedProject(SITE_A, { batches: [shree({ paymentStatus: "partial", amountPaid: 30000 })] });
    await mongoose.connection.collection("paymentcommitments").insertOne({
      entityType: "material", entityId: new Types.ObjectId(CEMENT), status: "pending", amountDue: 5000, totalCost: 35000,
    });
    await editCement({ perUnitCost: 360 });
    expect(await mongoose.connection.collection("paymentcommitments").findOne({})).toMatchObject({ amountDue: 6000, totalCost: 36000 });
    await editCement({ qnt: 100, perUnitCost: 300 });
    expect(await readBatch(SITE_A, CEMENT)).toMatchObject({ paymentStatus: "full" });
    expect(await mongoose.connection.collection("paymentcommitments").findOne({})).toMatchObject({ status: "resolved" });
  });

  it("refuses a total below what is already paid", async () => {
    await seedProject(SITE_A, { batches: [shree({ paymentStatus: "partial", amountPaid: 20000 })] });
    const res = await editCement({ qnt: 50 });
    expect(res.status).toBe(400);
    expect(await readBatch(SITE_A, CEMENT)).toMatchObject({ qnt: 100, totalCost: 35000 });
  });

  it("refuses stock that was moved out or moved in (rule B)", async () => {
    await seedProject(SITE_A, { batches: [shree({ qnt: 60, totalCost: 21000, billAmount: 35000 })] });
    const out = await editCement({ perUnitCost: 360 });
    expect(out.status).toBe(409);
    expect(out.body.message).toBe("Some of this stock was moved to another site");
    await clearTestDatabase();
    await seedProject(SITE_A, { batches: [shree({ paymentStatus: undefined, amountPaid: undefined, billAmount: 0 })] });
    const into = await editCement({ perUnitCost: 360 });
    expect(into.status).toBe(409);
    expect(into.body.message).toBe("This stock was moved here from another site");
  });

  it("never takes billAmount from the request (rule A)", async () => {
    await seedProject(SITE_A, { batches: [shree()] });
    await editCement({ billAmount: 1, perUnitCost: 360 });
    expect((await readBatch(SITE_A, CEMENT)).billAmount).toBeUndefined();
  });
});

describe("DELETE /api/material", () => {
  it("deletes an unused purchase and lowers spent by its cost", async () => {
    await seedProject(SITE_A, { batches: [shree()], spent: 35000 });
    expect((await deleteCement()).status).toBe(200);
    expect(await readBatch(SITE_A, CEMENT)).toBeNull();
    expect((await readProject(SITE_A)).spent).toBe(0);
  });

  it("refuses while money is due and some stock was used (rule F)", async () => {
    await seedProject(SITE_A, { batches: [shree({ qnt: 40, totalCost: 35000 })], spent: 35000 });
    expect((await deleteCement()).status).toBe(409);
    expect(await readBatch(SITE_A, CEMENT)).not.toBeNull();
  });

  it("refuses while money is due and some stock was moved (rule F)", async () => {
    await seedProject(SITE_A, { batches: [shree({ qnt: 60, totalCost: 21000, billAmount: 35000 })], spent: 21000 });
    expect((await deleteCement()).status).toBe(409);
  });

  it("closes the batch's open promise (Step 5, problem 11)", async () => {
    await seedProject(SITE_A, { batches: [shree()], spent: 35000 });
    await mongoose.connection.collection("paymentcommitments").insertOne({
      entityType: "material", entityId: new Types.ObjectId(CEMENT), status: "reminded", amountDue: 35000, totalCost: 35000,
    });
    expect((await deleteCement()).status).toBe(200);
    expect(await mongoose.connection.collection("paymentcommitments").findOne({})).toMatchObject({ status: "resolved", resolvedReason: "deleted" });
  });

  it("a refused delete leaves the promise open", async () => {
    await seedProject(SITE_A, { batches: [shree({ qnt: 40, totalCost: 35000 })], spent: 35000 });
    await mongoose.connection.collection("paymentcommitments").insertOne({
      entityType: "material", entityId: new Types.ObjectId(CEMENT), status: "pending", amountDue: 35000, totalCost: 35000,
    });
    expect((await deleteCement()).status).toBe(409);
    expect(await mongoose.connection.collection("paymentcommitments").findOne({})).toMatchObject({ status: "pending" });
  });

  it("lowers spent only by what is left (quantity × rate) once some was used and it is paid", async () => {
    await seedProject(SITE_A, { batches: [shree({ qnt: 40, totalCost: 35000, paymentStatus: "full", amountPaid: 35000 })], spent: 35000 });
    expect((await deleteCement()).status).toBe(200);
    expect((await readProject(SITE_A)).spent).toBe(35000 - 40 * 350);
  });
});

it("PUT /api/material is removed: no app uses it, and it replaced the whole stock list", () => {
  expect((materialRoute as Record<string, unknown>).PUT).toBeUndefined();
});

// Item 6: the "full" and "partial" checks accept what the current app sends.
// The amounts below are built exactly as the app builds them
// (xsite components/details/materialform/MaterialFormModal.tsx: cost = perUnitCost × quantity;
// full: each material's own cost; partial: the typed amount split by each material's share).
// The app's purchase form has no GST field and never rounds: a GST rate is typed into the price.
describe("POST /api/material: what the app sends passes the paid-amount check (item 6)", () => {
  const items = [
    { materialName: "Cement", unit: "bags", qnt: 12, perUnitCost: 413 }, // ₹350 + 18% GST
    { materialName: "Sand", unit: "brass", qnt: 7.5, perUnitCost: 41.3 }, // decimals
    { materialName: "Steel", unit: "kg", qnt: 3, perUnitCost: 333.33 }, // ₹999.99
    { materialName: "Tiles", unit: "pcs", qnt: 3, perUnitCost: 0.1 }, // 0.30000000000000004
  ];
  const cost = (m: { qnt: number; perUnitCost: number }) => m.perUnitCost * m.qnt;
  const total = items.reduce((s, m) => s + cost(m), 0);
  const send = (paymentStatus: string, paidTotal: number) =>
    call(buy, "POST", "/api/material", items.map((m) => ({
      projectId: SITE_A, specs: {}, mergeIfExists: true, ...m, paymentStatus,
      amountPaid: paymentStatus === "full" ? cost(m) : paymentStatus === "partial" ? (cost(m) / total) * paidTotal : 0,
      ...(paymentStatus === "full" ? {} : { commitmentDate: "2026-12-30" }),
    })));
  const saved = async () =>
    (await readProject(SITE_A)).MaterialAvailable.map((m: any) => `${m.name}:${m.paymentStatus}`).sort();

  it("full: every material saved as fully paid", async () => {
    await seedProject(SITE_A);
    const res = await send("full", total);
    expect(res.body.results?.every((r: any) => r.success) ?? res.body.success).toBe(true);
    expect(await saved()).toEqual(["Cement:full", "Sand:full", "Steel:full", "Tiles:full"]);
  });

  it.each([
    ["a round amount", 3000],
    ["the total rounded down to whole rupees", Math.floor(total)],
    ["one rupee less than the total", total - 1],
  ])("partial with %s: all saved, and what is due is what was not paid", async (_label, paid) => {
    await seedProject(SITE_A);
    const res = await send("partial", paid);
    expect(res.body.results?.every((r: any) => r.success) ?? res.body.success).toBe(true);
    const batches = (await readProject(SITE_A)).MaterialAvailable;
    expect(batches).toHaveLength(4);
    const due = batches.reduce((s: number, m: any) => s + (m.totalCost - m.amountPaid), 0);
    expect(due).toBeCloseTo(total - paid, 6);
    // A material whose share came to its whole cost (within a paisa) is fully paid; the rest partly
    for (const m of batches) {
      expect(m.paymentStatus).toBe(m.totalCost - m.amountPaid > 0.01 ? "partial" : "full");
    }
    expect(batches.find((m: any) => m.name === "Cement").paymentStatus).toBe("partial");
  });

  it("unpaid: saved as unpaid", async () => {
    await seedProject(SITE_A);
    await send("unpaid", 0);
    expect(await saved()).toEqual(["Cement:unpaid", "Sand:unpaid", "Steel:unpaid", "Tiles:unpaid"]);
  });

  it("a cost with paise, paid rounded up to the next rupee, is refused: never paid above the bill (the app refuses it too)", async () => {
    await seedProject(SITE_A);
    const res = await call(buy, "POST", "/api/material", {
      projectId: SITE_A, materialName: "Steel", unit: "kg", specs: {}, qnt: 2, perUnitCost: 499.75,
      paymentStatus: "full", amountPaid: 1000,
    });
    expect(res.body.results?.[0]?.success ?? res.body.success).toBe(false);
  });

  it("partial for the whole purchase's cost is still refused", async () => {
    await seedProject(SITE_A);
    const res = await send("partial", total);
    expect(res.body.results?.some((r: any) => r.success) ?? res.body.success).toBe(false);
    expect((await readProject(SITE_A)).MaterialAvailable).toHaveLength(0);
  });
});
