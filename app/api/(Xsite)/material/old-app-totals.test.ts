/* eslint-disable @typescript-eslint/no-explicit-any -- route answers */
// Step 3A: old apps add up a site's material cost as the totalCost of every
// batch from GET /api/material plus every usage from GET /api/material-usage
// (xsite utils/materialStockReport.ts and details.tsx). These totals must stay
// what they are today after using, moving and merging stock. This file passes
// on the code before Step 3A too.
jest.mock("@/lib/db", () => ({ __esModule: true, default: jest.fn(async () => undefined) }));
jest.mock("@/lib/utils/redis-helpers", () => jest.requireActual("@/lib/testing/materialHarness").fakeRedisHelpers);
jest.mock("@/lib/redis", () => ({
  client: null,
  safeRedisOperation: async (op: () => Promise<unknown>, fallback: unknown) => {
    try {
      return await op();
    } catch {
      return fallback;
    }
  },
}));
jest.mock("@/lib/utils/client-validation", () => ({ requireValidClient: jest.fn(async () => undefined) }));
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

import { GET as listAvailable, POST as buy } from "./route";
import { GET as listUsed, POST as useStock } from "../material-usage/route";
import { POST as transfer } from "./transfer/route";
import { POST as pay } from "./payment/route";
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import { cacheStore, COMPANY, SITE_A, SITE_B, type BatchSeed, call, seedProject } from "@/lib/testing/materialHarness";

jest.setTimeout(60_000);

const SECTION = "64b000000000000000000d01";
const CEMENT = "64b000000000000000000e01";

const shree = (extra: Partial<BatchSeed> = {}): BatchSeed => ({
  _id: CEMENT, qnt: 100, perUnitCost: 350, contractor_name: "Shree Traders", paymentStatus: "unpaid", amountPaid: 0, ...extra,
});

/** What an old app shows as the site's material cost */
const oldAppCost = async (projectId: string) => {
  const query = `projectId=${projectId}&clientId=${COMPANY}&page=1&limit=5000`;
  const available = (await call(listAvailable, "GET", `/api/material?${query}`)).body;
  const used = (await call(listUsed, "GET", `/api/material-usage?${query}`)).body;
  const rows: any[] = [
    ...(available.MaterialAvailable || available.materials || []),
    ...(used.MaterialUsed || used.materials || []),
  ];
  return rows.reduce((sum, m) => sum + Number(m.totalCost ?? Number(m.perUnitCost ?? 0) * Number(m.qnt ?? 0)), 0);
};
const use = (qnt: number) =>
  call(useStock, "POST", "/api/material-usage", { projectId: SITE_A, materialId: CEMENT, qnt, sectionId: SECTION });
const move = (quantity: number) =>
  call(transfer, "POST", "/api/material/transfer", {
    fromProjectId: SITE_A, toProjectId: SITE_B, materialName: "Cement", unit: "bags", variantId: CEMENT,
    quantity, specs: {}, clientId: COMPANY,
  });

beforeAll(async () => {
  for (const level of ["log", "warn", "error"] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  await startTestDatabase();
});
afterAll(stopTestDatabase);
beforeEach(async () => {
  cacheStore.clear();
  await clearTestDatabase();
  await seedProject(SITE_A, { batches: [shree()], spent: 35000 });
  await seedProject(SITE_B);
});

it("use all: ₹35,000", async () => {
  expect((await use(100)).status).toBe(200);
  expect(await oldAppCost(SITE_A)).toBe(35000);
});

it("use all, then pay in full: ₹35,000", async () => {
  await use(100);
  // Before Step 3A this payment was refused (problem 1); the total is the same either way
  await call(pay, "POST", "/api/material/payment", { projectId: SITE_A, clientId: COMPANY, materialIds: [CEMENT], amountPaid: 35000 });
  expect(await oldAppCost(SITE_A)).toBe(35000);
});

it("use part: ₹49,000, as today", async () => {
  await use(40);
  // Problem 2: an old app counts the used 40 bags twice (₹35,000 + ₹14,000).
  // The server answer can't change without changing old apps' totals; the
  // new app works it out right in Step 3B.
  expect(await oldAppCost(SITE_A)).toBe(49000);
});

it("move all: ₹0 here and ₹35,000 at the new site", async () => {
  expect((await move(100)).status).toBe(200);
  expect(await oldAppCost(SITE_A)).toBe(0);
  expect(await oldAppCost(SITE_B)).toBe(35000);
});

it("move part: ₹21,000 here and ₹14,000 at the new site", async () => {
  await move(40);
  expect(await oldAppCost(SITE_A)).toBe(21000);
  expect(await oldAppCost(SITE_B)).toBe(14000);
});

it("move part, then use the rest here: ₹21,000 here", async () => {
  await move(40);
  await use(60);
  expect(await oldAppCost(SITE_A)).toBe(21000);
});

it("merge another purchase from the same vendor: ₹52,500", async () => {
  const bought = await call(buy, "POST", "/api/material", {
    projectId: SITE_A, materialName: "Cement", unit: "bags", specs: {}, qnt: 50, perUnitCost: 350, contractor_name: "Shree Traders",
  });
  expect(bought.body.results[0]).toMatchObject({ success: true, action: "merged" });
  expect(await oldAppCost(SITE_A)).toBe(52500);
});
