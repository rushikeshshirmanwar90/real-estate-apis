/* eslint-disable @typescript-eslint/no-explicit-any -- route answers */
// Step 3A: using stock never loses a due and never takes stock below 0.
// Runs the real usage and payment routes against a local test database.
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

import { POST as useOne } from "./route";
import { POST as useMany } from "../../material-usage-batch/route";
import { POST as pay } from "../material/payment/route";
import { clearTestDatabase, holdReadsUntilAll, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import { COMPANY, SITE_A, call, readBatch, readProject, seedProject } from "@/lib/testing/materialHarness";

jest.setTimeout(60_000);

const SECTION = "64b000000000000000000d01";
const CEMENT = "64b000000000000000000e01";
const SAND = "64b000000000000000000e02";
const OLD = "64b000000000000000000e03";

const one = (materialId: string, qnt: number) =>
  call(useOne, "POST", "/api/material-usage", { projectId: SITE_A, materialId, qnt, sectionId: SECTION });
const many = (usages: { materialId: string; quantity: number }[]) =>
  call(useMany, "POST", "/api/material-usage-batch", {
    projectId: SITE_A,
    clientId: COMPANY,
    sectionId: SECTION,
    materialUsages: usages,
    user: { userId: "u1", fullName: "Site Engineer" },
  });

beforeAll(async () => {
  for (const level of ["log", "warn", "error"] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  await startTestDatabase();
});
afterAll(stopTestDatabase);
beforeEach(clearTestDatabase);

describe("a batch used up while money is due", () => {
  it.each([
    ["single route", () => one(CEMENT, 100)],
    ["batch route", () => many([{ materialId: CEMENT, quantity: 100 }])],
  ])("stays at quantity 0 and can still be paid (%s)", async (_label, useAll) => {
    await seedProject(SITE_A, {
      batches: [{ _id: CEMENT, qnt: 100, perUnitCost: 350, contractor_name: "Shree Traders", paymentStatus: "unpaid", amountPaid: 0 }],
    });
    expect((await useAll()).status).toBe(200);
    expect(await readBatch(SITE_A, CEMENT)).toMatchObject({ qnt: 0, totalCost: 35000, amountPaid: 0 });

    const paid = await call(pay, "POST", "/api/material/payment", {
      projectId: SITE_A, clientId: COMPANY, materialIds: [CEMENT], amountPaid: 35000,
    });
    expect(paid.status).toBe(200);
    expect(await readBatch(SITE_A, CEMENT)).toMatchObject({ amountPaid: 35000, paymentStatus: "full" });
  });

  it("keeps a fully paid batch at 0, so the shop order sync can still read what was paid", async () => {
    await seedProject(SITE_A, { batches: [{ _id: CEMENT, qnt: 10, perUnitCost: 350, paymentStatus: "full", amountPaid: 3500 }] });
    expect((await one(CEMENT, 10)).status).toBe(200);
    expect(await readBatch(SITE_A, CEMENT)).toMatchObject({ qnt: 0, amountPaid: 3500 });
  });

  it("still removes a used-up batch that never had a payment status", async () => {
    await seedProject(SITE_A, { batches: [{ _id: CEMENT, qnt: 10, perUnitCost: 350 }] });
    expect((await one(CEMENT, 10)).status).toBe(200);
    expect(await readBatch(SITE_A, CEMENT)).toBeNull();
  });
});

describe("the clean-up after a usage", () => {
  it.each([
    ["single route", () => one(CEMENT, 5)],
    ["batch route", () => many([{ materialId: CEMENT, quantity: 5 }])],
  ])("touches only the batches used in that request (%s)", async (_label, use) => {
    await seedProject(SITE_A, {
      batches: [
        { _id: CEMENT, qnt: 10, perUnitCost: 350 },
        { _id: OLD, name: "Steel", unit: "kg", qnt: 0, perUnitCost: 60 },
      ],
    });
    expect((await use()).status).toBe(200);
    expect(await readBatch(SITE_A, OLD)).toMatchObject({ qnt: 0 });
  });

  it("leaves used-up batches out of the usage answer", async () => {
    await seedProject(SITE_A, {
      batches: [
        { _id: CEMENT, qnt: 10, perUnitCost: 350, paymentStatus: "unpaid", amountPaid: 0 },
        { _id: SAND, name: "Sand", unit: "brass", qnt: 4, perUnitCost: 5000 },
      ],
    });
    const single = await one(CEMENT, 10);
    expect(single.body.data.materialAvailable.map((m: any) => String(m._id))).toEqual([SAND]);
    const batched = await many([{ materialId: SAND, quantity: 1 }]);
    expect(batched.body.data.materialAvailable.map((m: any) => String(m._id))).toEqual([SAND]);
  });
});

describe("two usages at the same moment", () => {
  it("can't take stock below 0 (single route)", async () => {
    await seedProject(SITE_A, { batches: [{ _id: CEMENT, qnt: 10, perUnitCost: 350 }] });
    const release = holdReadsUntilAll("Projects", 2);
    const results = await Promise.all([one(CEMENT, 8), one(CEMENT, 8)]).finally(release);

    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    const project = await readProject(SITE_A);
    expect(project.MaterialAvailable[0].qnt).toBe(2);
    expect(project.MaterialUsed).toHaveLength(1);
  });

  it("can't take stock below 0 (batch route)", async () => {
    await seedProject(SITE_A, { batches: [{ _id: CEMENT, qnt: 10, perUnitCost: 350 }] });
    const release = holdReadsUntilAll("Projects", 2);
    const results = await Promise.all([
      many([{ materialId: CEMENT, quantity: 8 }]),
      many([{ materialId: CEMENT, quantity: 8 }]),
    ]).finally(release);

    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    const project = await readProject(SITE_A);
    expect(project.MaterialAvailable[0].qnt).toBe(2);
    expect(project.MaterialUsed).toHaveLength(1);
  });

  it("uses all materials of a batch request or none", async () => {
    await seedProject(SITE_A, {
      batches: [
        { _id: CEMENT, qnt: 10, perUnitCost: 350 },
        { _id: SAND, name: "Sand", unit: "brass", qnt: 10, perUnitCost: 5000 },
      ],
    });
    const release = holdReadsUntilAll("Projects", 2);
    const results = await Promise.all([
      many([{ materialId: CEMENT, quantity: 5 }, { materialId: SAND, quantity: 8 }]),
      one(SAND, 8),
    ]).finally(release);

    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    const project = await readProject(SITE_A);
    const usedOf = (name: string) =>
      project.MaterialUsed.filter((u: any) => u.name === name).reduce((s: number, u: any) => s + u.qnt, 0);
    const left = (id: string) => project.MaterialAvailable.find((m: any) => String(m._id) === id)?.qnt ?? 0;
    expect(left(CEMENT) + usedOf("Cement")).toBe(10);
    expect(left(SAND) + usedOf("Sand")).toBe(10);
    expect(left(SAND)).toBeGreaterThanOrEqual(0);
  });

  it("refuses a batch request that names the same batch twice for more than is left", async () => {
    await seedProject(SITE_A, { batches: [{ _id: CEMENT, qnt: 10, perUnitCost: 350 }] });
    const res = await many([{ materialId: CEMENT, quantity: 6 }, { materialId: CEMENT, quantity: 6 }]);
    expect(res.status).toBe(400);
    expect(await readBatch(SITE_A, CEMENT)).toMatchObject({ qnt: 10 });
  });
});
