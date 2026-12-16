/* eslint-disable @typescript-eslint/no-explicit-any -- route answers */
// Step 3A: moving stock to another site keeps the vendor's due at the site that
// bought it. Problem 4, rules A, C, E, G and H.
let mockUseTransactions = true;
jest.mock("@/lib/db", () => ({ __esModule: true, default: jest.fn(async () => undefined) }));
jest.mock("@/lib/utils/redis-helpers", () => jest.requireActual("@/lib/testing/materialHarness").fakeRedisHelpers);
jest.mock("@/lib/utils/transaction-helper", () => {
  const actual = jest.requireActual("@/lib/utils/transaction-helper");
  return {
    ...actual,
    // Rule H is tested both with a transaction and on a database without one
    withOptionalTransaction: (op: (s?: unknown) => Promise<unknown>) =>
      mockUseTransactions ? actual.withOptionalTransaction(op) : op(undefined),
  };
});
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

import { Types } from "mongoose";
import { POST as transfer } from "./route";
import { POST as pay } from "../payment/route";
import { Projects } from "@/lib/models/Project";
import { clearTestDatabase, holdReadsUntilAll, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import { COMPANY, SITE_A, SITE_B, type BatchSeed, call, readBatch, readProject, seedProject } from "@/lib/testing/materialHarness";

jest.setTimeout(60_000);

const CEMENT = "64b000000000000000000e01";
const AT_B = "64b000000000000000000e09";

const shree = (extra: Partial<BatchSeed> = {}): BatchSeed => ({
  _id: CEMENT, qnt: 100, perUnitCost: 350, contractor_name: "Shree Traders", paymentStatus: "unpaid", amountPaid: 0, ...extra,
});
const move = (quantity: number, extra: Record<string, unknown> = {}) =>
  call(transfer, "POST", "/api/material/transfer", {
    fromProjectId: SITE_A, toProjectId: SITE_B, materialName: "Cement", unit: "bags", variantId: CEMENT,
    quantity, specs: {}, clientId: COMPANY, ...extra,
  });
const cementAtB = async () => (await readProject(SITE_B)).MaterialAvailable.filter((m: any) => m.name === "Cement");

beforeAll(async () => {
  for (const level of ["log", "warn", "error"] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  await startTestDatabase();
});
afterAll(stopTestDatabase);
beforeEach(async () => {
  mockUseTransactions = true;
  jest.restoreAllMocks();
  for (const level of ["log", "warn", "error"] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  await clearTestDatabase();
});

describe("the site that bought the stock keeps the vendor's due (problem 4)", () => {
  it("after moving all of an unpaid batch, it stays at 0 and can still be paid", async () => {
    await seedProject(SITE_A, { batches: [shree()], spent: 35000 });
    await seedProject(SITE_B);
    expect((await move(100)).status).toBe(200);

    expect(await readBatch(SITE_A, CEMENT)).toMatchObject({ qnt: 0, totalCost: 0, billAmount: 35000, amountPaid: 0 });
    const paid = await call(pay, "POST", "/api/material/payment", { projectId: SITE_A, clientId: COMPANY, materialIds: [CEMENT], amountPaid: 35000 });
    expect(paid.status).toBe(200);
    expect(await readBatch(SITE_A, CEMENT)).toMatchObject({ amountPaid: 35000, paymentStatus: "full" });
  });

  it("after moving part, the due is still the whole bill; the cost moves as today", async () => {
    await seedProject(SITE_A, { batches: [shree({ paymentStatus: "partial", amountPaid: 20000 })], spent: 35000 });
    await seedProject(SITE_B, { spent: 0 });
    expect((await move(40)).status).toBe(200);

    expect(await readBatch(SITE_A, CEMENT)).toMatchObject({ qnt: 60, totalCost: 21000, billAmount: 35000, amountPaid: 20000 });
    expect((await readProject(SITE_A)).spent).toBe(21000);
    expect((await readProject(SITE_B)).spent).toBe(14000);
    const paid = await call(pay, "POST", "/api/material/payment", { projectId: SITE_A, clientId: COMPANY, materialIds: [CEMENT], amountPaid: 50000 });
    expect(paid.body.data.appliedAmount).toBe(15000);
  });

  it("a fully paid batch moved entirely is kept at 0 (rule E); an untracked one is removed", async () => {
    await seedProject(SITE_A, {
      batches: [shree({ paymentStatus: "full", amountPaid: 35000 }), { _id: AT_B, name: "Sand", unit: "brass", qnt: 2, perUnitCost: 5000 }],
    });
    await seedProject(SITE_B);
    expect((await move(100)).status).toBe(200);
    expect(await readBatch(SITE_A, CEMENT)).toMatchObject({ qnt: 0, amountPaid: 35000 });
    expect((await move(2, { materialName: "Sand", unit: "brass", variantId: AT_B })).status).toBe(200);
    expect(await readBatch(SITE_A, AT_B)).toBeNull();
  });
});

describe("billAmount (rule A)", () => {
  it("is set only on the first move out, and never taken from the request", async () => {
    await seedProject(SITE_A, { batches: [shree()] });
    await seedProject(SITE_B);
    await move(40, { billAmount: 1 });
    await move(20, { billAmount: 1 });
    expect(await readBatch(SITE_A, CEMENT)).toMatchObject({ qnt: 40, totalCost: 14000, billAmount: 35000 });
  });
});

describe("stock arriving by transfer (rule C)", () => {
  it("gets billAmount 0 and the vendor's name", async () => {
    await seedProject(SITE_A, { batches: [shree()] });
    await seedProject(SITE_B);
    await move(40);
    const [arrived] = await cementAtB();
    expect(arrived).toMatchObject({ qnt: 40, perUnitCost: 350, totalCost: 14000, billAmount: 0, contractor_name: "Shree Traders" });
    expect(arrived.paymentStatus).toBeUndefined();
  });

  it("merges only with transferred-in stock of the same vendor and price", async () => {
    await seedProject(SITE_A, { batches: [shree()] });
    // Site B already bought Shree cement at ₹350 itself: that is its own bill, never merged
    await seedProject(SITE_B, { batches: [{ _id: AT_B, qnt: 10, perUnitCost: 350, contractor_name: "Shree Traders", paymentStatus: "unpaid", amountPaid: 0 }] });
    await move(40);
    await move(20);
    const atB = await cementAtB();
    expect(atB).toHaveLength(2);
    expect(await readBatch(SITE_B, AT_B)).toMatchObject({ qnt: 10, totalCost: 3500 });
    expect(atB.find((m: any) => String(m._id) !== AT_B)).toMatchObject({ qnt: 60, totalCost: 21000, billAmount: 0 });
  });

  it("does not merge with transferred-in stock of another vendor, or one at 0", async () => {
    await seedProject(SITE_A, { batches: [shree()] });
    await seedProject(SITE_B, {
      batches: [
        { _id: AT_B, qnt: 5, perUnitCost: 350, contractor_name: "Patil Cement", billAmount: 0 },
        { qnt: 0, perUnitCost: 350, contractor_name: "Shree Traders", billAmount: 0 },
      ],
    });
    await move(40);
    expect(await cementAtB()).toHaveLength(3);
  });
});

describe("two moves at the same moment (rule G)", () => {
  it("can't take the source below 0", async () => {
    await seedProject(SITE_A, { batches: [shree()] });
    await seedProject(SITE_B);
    const release = holdReadsUntilAll("Projects", 4);
    const results = await Promise.all([move(60), move(60)]).finally(release);
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(await readBatch(SITE_A, CEMENT)).toMatchObject({ qnt: 40 });
    expect((await cementAtB()).reduce((s: number, m: any) => s + m.qnt, 0)).toBe(60);
  });
});

describe("saving the new site fails (rule H)", () => {
  const failWritesTo = (projectId: string) => {
    for (const method of ["updateOne", "findOneAndUpdate", "bulkWrite"] as const) {
      const original = (Projects as any)[method].bind(Projects);
      jest.spyOn(Projects as any, method).mockImplementation((...args: any[]) => {
        const filter = args[0] ?? {};
        if (String(filter._id) === projectId) throw new Error("disk full");
        return original(...args);
      });
    }
    const originalSave = Projects.prototype.save;
    jest.spyOn(Projects.prototype, "save").mockImplementation(function (this: any, ...args: any[]) {
      // Like a real write error: the other site's save is already under way
      if (String(this._id) === projectId) return new Promise((_resolve, reject) => setTimeout(() => reject(new Error("disk full")), 50));
      return originalSave.apply(this, args as any);
    });
  };

  it.each([
    ["with a transaction", true],
    ["without a transaction", false],
  ])("returns an error and leaves the old site as it was (%s)", async (_label, useTransactions) => {
    mockUseTransactions = useTransactions;
    await seedProject(SITE_A, { batches: [shree({ paymentStatus: "partial", amountPaid: 5000 })], spent: 35000 });
    await seedProject(SITE_B, { spent: 1000 });
    const before = await readProject(SITE_A);
    failWritesTo(SITE_B);

    const res = await move(40);
    expect(res.status).toBe(500);
    const after = await readProject(SITE_A);
    expect(after.MaterialAvailable).toEqual(before.MaterialAvailable);
    expect(after.spent).toBe(35000);
    expect((await readProject(SITE_B)).MaterialAvailable).toEqual([]);
    expect((await readProject(SITE_B)).spent).toBe(1000);
  });

  it("the whole batch is put back when it was taken out entirely (without a transaction)", async () => {
    mockUseTransactions = false;
    await seedProject(SITE_A, { batches: [{ _id: CEMENT, qnt: 10, perUnitCost: 350 }], spent: 3500 });
    await seedProject(SITE_B);
    const before = await readProject(SITE_A);
    failWritesTo(SITE_B);

    expect((await move(10)).status).toBe(500);
    const after = await readProject(SITE_A);
    expect(after.MaterialAvailable).toEqual(before.MaterialAvailable);
    expect(after.spent).toBe(3500);
  });
});

it("refuses to move more than is left", async () => {
  await seedProject(SITE_A, { batches: [shree({ qnt: 0, totalCost: 35000 })] });
  await seedProject(SITE_B);
  expect((await move(1)).status).toBe(400);
  expect(new Types.ObjectId(CEMENT)).toBeTruthy();
});

describe("stock moved twice (A → B → C, then back to A)", () => {
  const SITE_C = "64b000000000000000000b03";
  const moveFrom = (from: string, to: string, variantId: string, quantity: number) =>
    call(transfer, "POST", "/api/material/transfer", {
      fromProjectId: from, toProjectId: to, materialName: "Cement", unit: "bags", variantId, quantity, specs: {}, clientId: COMPANY,
    });
  const cementAt = async (site: string) => (await readProject(site)).MaterialAvailable.filter((m: any) => m.name === "Cement");

  it("keeps the whole due at the site that bought it, once, and the cost follows the stock", async () => {
    await seedProject(SITE_A, { batches: [shree()], spent: 35000 });
    await seedProject(SITE_B);
    await seedProject(SITE_C, { name: "Site C" });

    expect((await moveFrom(SITE_A, SITE_B, CEMENT, 40)).status).toBe(200);
    const [atB] = await cementAt(SITE_B);
    expect((await moveFrom(SITE_B, SITE_C, String(atB._id), 30)).status).toBe(200);
    const [atC] = await cementAt(SITE_C);
    expect((await moveFrom(SITE_C, SITE_A, String(atC._id), 10)).status).toBe(200);

    // A: the bill stays on its own batch; stock that came back is a separate moved-in batch
    const atA = await cementAt(SITE_A);
    expect(atA).toHaveLength(2);
    expect(atA.find((m: any) => String(m._id) === CEMENT)).toMatchObject({ qnt: 60, totalCost: 21000, billAmount: 35000, amountPaid: 0 });
    expect(atA.find((m: any) => String(m._id) !== CEMENT)).toMatchObject({ qnt: 10, totalCost: 3500, billAmount: 0 });
    // B and C: moving on never turns their billAmount 0 into a bill
    expect(await cementAt(SITE_B)).toEqual([expect.objectContaining({ qnt: 10, totalCost: 3500, billAmount: 0 })]);
    expect(await cementAt(SITE_C)).toEqual([expect.objectContaining({ qnt: 20, totalCost: 7000, billAmount: 0 })]);

    // Cost: the 100 bags cost ₹35,000 in all, wherever they are now
    const spent = await Promise.all([SITE_A, SITE_B, SITE_C].map(async (s) => (await readProject(s)).spent));
    expect(spent).toEqual([24500, 3500, 7000]);

    // Due: ₹35,000 once, payable only at Site A
    const payAt = (site: string, ids: string[]) =>
      call(pay, "POST", "/api/material/payment", { projectId: site, clientId: COMPANY, materialIds: ids, amountPaid: 50000 });
    expect((await payAt(SITE_B, [String(atB._id)])).status).toBe(404);
    expect((await payAt(SITE_C, [String(atC._id)])).status).toBe(404);
    const paid = await payAt(SITE_A, atA.map((m: any) => String(m._id)));
    expect(paid.body.data.appliedAmount).toBe(35000);
  });
});
