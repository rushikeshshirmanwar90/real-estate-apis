/* eslint-disable @typescript-eslint/no-explicit-any -- route answers */
// Step 3A: adding stock to a batch the user picked. Rules D, B, G and A.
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

import { POST as addStock } from "./route";
import { POST as pay } from "../payment/route";
import { clearTestDatabase, holdReadsUntilAll, pauseAfterRead, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import { COMPANY, SITE_A, type BatchSeed, call, readBatch, readProject, seedProject } from "@/lib/testing/materialHarness";

jest.setTimeout(60_000);

const CEMENT = "64b000000000000000000e01";
const shree = (extra: Partial<BatchSeed> = {}): BatchSeed => ({
  _id: CEMENT, qnt: 100, perUnitCost: 350, contractor_name: "Shree Traders", paymentStatus: "unpaid", amountPaid: 0, ...extra,
});
const add = (extra: Record<string, unknown> = {}) =>
  call(addStock, "POST", "/api/material/add-stock", {
    materialId: CEMENT, clientId: COMPANY, quantity: 50, perUnitCost: 350, contractor_name: "Shree Traders", ...extra,
  });

beforeAll(async () => {
  for (const level of ["log", "warn", "error"] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  await startTestDatabase();
});
afterAll(stopTestDatabase);
beforeEach(clearTestDatabase);

it("refuses a batch at quantity 0 (rule D)", async () => {
  await seedProject(SITE_A, { batches: [shree({ qnt: 0, totalCost: 35000 })] });
  const res = await add();
  expect(res.status).toBe(400);
  expect((await readProject(SITE_A)).MaterialAvailable).toHaveLength(1);
  expect(await readBatch(SITE_A, CEMENT)).toMatchObject({ qnt: 0, totalCost: 35000 });
});

it("refuses stock that was moved out or moved in (rule B)", async () => {
  await seedProject(SITE_A, { batches: [shree({ qnt: 60, totalCost: 21000, billAmount: 35000 })] });
  const out = await add();
  expect(out.status).toBe(409);
  expect(out.body.error).toBe("Some of this stock was moved to another site");
  expect(await readBatch(SITE_A, CEMENT)).toMatchObject({ qnt: 60, totalCost: 21000 });

  await clearTestDatabase();
  await seedProject(SITE_A, { batches: [shree({ paymentStatus: undefined, amountPaid: undefined, billAmount: 0 })] });
  const into = await add();
  expect(into.status).toBe(409);
  expect(into.body.error).toBe("This stock was moved here from another site");
});

it("a payment at the same moment as add-stock loses nothing (rule G)", async () => {
  await seedProject(SITE_A, { batches: [shree()], spent: 35000 });
  const release = holdReadsUntilAll("Projects", 2);
  const [paid, added] = await Promise.all([
    call(pay, "POST", "/api/material/payment", { projectId: SITE_A, clientId: COMPANY, materialIds: [CEMENT], amountPaid: 10000 }),
    add({ paymentStatus: "partial", amountPaid: 2000, commitmentDate: "2026-12-30" }),
  ]).finally(release);

  expect(paid.status).toBe(200);
  expect(added.status).toBe(200);
  expect(await readBatch(SITE_A, CEMENT)).toMatchObject({
    qnt: 150, totalCost: 52500, amountPaid: 12000, paymentStatus: "partial",
  });
  expect((await readProject(SITE_A)).spent).toBe(52500);
});

it("…even when the payment is saved between add-stock's read and its write", async () => {
  await seedProject(SITE_A, { batches: [shree()], spent: 35000 });
  const paused = pauseAfterRead("Projects", 1);
  const adding = add({ paymentStatus: "partial", amountPaid: 2000, commitmentDate: "2026-12-30" });
  await paused.reached;
  const paid = await call(pay, "POST", "/api/material/payment", { projectId: SITE_A, clientId: COMPANY, materialIds: [CEMENT], amountPaid: 10000 });
  paused.open();
  const added = await adding;

  expect(paid.status).toBe(200);
  expect(added.status).toBe(200);
  expect(await readBatch(SITE_A, CEMENT)).toMatchObject({
    qnt: 150, totalCost: 52500, amountPaid: 12000, paymentStatus: "partial",
  });
});

it("never takes billAmount from the request (rule A)", async () => {
  await seedProject(SITE_A, { batches: [shree()] });
  const res = await add({ contractor_name: "Patil Cement", billAmount: 1 });
  expect(res.body.action).toBe("created");
  const created = (await readProject(SITE_A)).MaterialAvailable.find((m: any) => m.contractor_name === "Patil Cement");
  expect(created.billAmount).toBeUndefined();
});

describe("the paid amount must match the payment status (Step 4, problem 8)", () => {
  const promised = { commitmentDate: "2026-12-30" };
  it.each([
    ["'full' with ₹0", { paymentStatus: "full", amountPaid: 0 }],
    ["'full' below the cost", { paymentStatus: "full", amountPaid: 10000 }],
    ["'partial' at the cost", { paymentStatus: "partial", amountPaid: 17500, ...promised }],
    ["a paid amount above the cost", { paymentStatus: "unpaid", amountPaid: 18000, ...promised }],
  ])("refuses %s, and changes nothing", async (_label, payment) => {
    await seedProject(SITE_A, { batches: [shree()] });
    const res = await add(payment);
    expect(res.status).toBe(400);
    expect(await readBatch(SITE_A, CEMENT)).toMatchObject({ qnt: 100, amountPaid: 0 });
  });

  it("checks against the stored price when the request sends none", async () => {
    await seedProject(SITE_A, { batches: [shree()] });
    expect((await add({ perUnitCost: undefined, paymentStatus: "full", amountPaid: 17500 })).status).toBe(200);
    expect(await readBatch(SITE_A, CEMENT)).toMatchObject({ qnt: 150, amountPaid: 17500 });
  });
});

// Item 6: as the app sends it (MaterialCardEnhanced.tsx): full = quantity × price, with decimals
it.each([
  ["a decimal price and quantity", 7.5, 41.3],
  ["a price with 18% GST typed in", 12, 413],
  ["paise that don't add up exactly", 3, 0.1],
])("full with %s is accepted", async (_label, quantity, perUnitCost) => {
  await seedProject(SITE_A, { batches: [shree()] });
  const res = await add({ quantity, perUnitCost, paymentStatus: "full", amountPaid: quantity * perUnitCost });
  expect(res.status).toBe(200);
});
