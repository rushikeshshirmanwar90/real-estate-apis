/* eslint-disable @typescript-eslint/no-explicit-any -- route answers */
// Step 3A, rules D3, E and J: batches kept at quantity 0 are hidden from every
// answer old apps read, and shown to the new app only while money is due.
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
  staffAccessError: async () => null,
}));

import mongoose, { Types } from "mongoose";
import { GET as listMaterial } from "./route";
import { GET as getProjects } from "../../project/route";
import { GET as getProjectById } from "../../project/[id]/route";
import { GET as getStaff } from "../../users/staff/route";
import { GET as getAnalytics } from "../../analytics/route";
import { Projects } from "@/lib/models/Project";
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import { COMPANY, SITE_A, cacheStore, call, seedProject } from "@/lib/testing/materialHarness";

jest.setTimeout(60_000);

const IN_STOCK = "64b000000000000000000e01";
const UNPAID_AT_0 = "64b000000000000000000e02";
const PAID_AT_0 = "64b000000000000000000e03";
const UNTRACKED_AT_0 = "64b000000000000000000e04";
const STAFF = "64b000000000000000000f01";

const ids = (list: any[] = []) => list.map((m) => String(m._id)).sort();

beforeAll(async () => {
  for (const level of ["log", "warn", "error"] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  await startTestDatabase();
});
afterAll(stopTestDatabase);
beforeEach(async () => {
  await clearTestDatabase();
  cacheStore.clear();
  await seedProject(SITE_A, {
    batches: [
      { _id: IN_STOCK, qnt: 10, perUnitCost: 350 },
      { _id: UNPAID_AT_0, name: "Sand", unit: "brass", qnt: 0, perUnitCost: 5000, totalCost: 20000, paymentStatus: "partial", amountPaid: 5000 },
      { _id: PAID_AT_0, name: "Steel", unit: "kg", qnt: 0, perUnitCost: 60, totalCost: 6000, paymentStatus: "full", amountPaid: 6000 },
      { _id: UNTRACKED_AT_0, name: "Bricks", unit: "nos", qnt: 0, perUnitCost: 8, totalCost: 8000 },
    ],
    used: [{ name: "Sand", unit: "brass", specs: {}, qnt: 4, perUnitCost: 5000, totalCost: 20000, sectionId: "s1" }],
  });
});

describe("GET /api/material", () => {
  const list = (extra = "") =>
    call(listMaterial, "GET", `/api/material?projectId=${SITE_A}&clientId=${COMPANY}&limit=50${extra}`);

  it("leaves out batches at quantity 0, and counts pages without them", async () => {
    const res = await list();
    expect(ids(res.body.MaterialAvailable)).toEqual([IN_STOCK]);
    expect(res.body.pagination.totalItems).toBe(1);
  });

  it("with includeUsedUp=1 also returns a batch at 0 while money is due on it", async () => {
    const res = await list("&includeUsedUp=1");
    expect(ids(res.body.MaterialAvailable)).toEqual([IN_STOCK, UNPAID_AT_0]);
    expect(res.body.pagination.totalItems).toBe(2);
  });

  it("caches the two answers separately", async () => {
    await list();
    const withUsedUp = await list("&includeUsedUp=1");
    expect(ids(withUsedUp.body.MaterialAvailable)).toEqual([IN_STOCK, UNPAID_AT_0]);
    const plain = await list();
    expect(ids(plain.body.MaterialAvailable)).toEqual([IN_STOCK]);
  });
});

describe("other routes that send MaterialAvailable (rule J)", () => {
  it("GET /api/project?id= leaves them out, cached or not", async () => {
    for (let i = 0; i < 2; i++) {
      const res = await call(getProjects, "GET", `/api/project?id=${SITE_A}&clientId=${COMPANY}`);
      expect(ids(res.body.data.MaterialAvailable)).toEqual([IN_STOCK]);
    }
    expect(cacheStore.has(`project:${SITE_A}`)).toBe(true);
  });

  it("GET /api/project (list) leaves them out, cached or not", async () => {
    for (let i = 0; i < 2; i++) {
      const res = await call(getProjects, "GET", `/api/project?clientId=${COMPANY}`);
      expect(ids(res.body.data[0].MaterialAvailable)).toEqual([IN_STOCK]);
    }
  });

  it("GET /api/project/[id] leaves them out", async () => {
    const res = await call(getProjectById, "GET", `/api/project/${SITE_A}?clientId=${COMPANY}`, undefined, {
      params: Promise.resolve({ id: SITE_A }),
    });
    expect(ids(res.body.data.MaterialAvailable)).toEqual([IN_STOCK]);
  });

  it("GET /api/users/staff?id= leaves them out of the staff member's projects", async () => {
    await mongoose.connection.collection("staffs").insertOne({
      _id: new Types.ObjectId(STAFF),
      firstName: "Ravi",
      lastName: "Patil",
      email: "ravi@build.in",
      clients: [{ clientId: COMPANY, clientName: "Patil Constructions" }],
      assignedProjects: [
        { projectId: new Types.ObjectId(SITE_A), clientId: new Types.ObjectId(COMPANY), projectName: "Site A", clientName: "Patil Constructions" },
      ],
    });
    const res = await call(getStaff, "GET", `/api/users/staff?id=${STAFF}&clientId=${COMPANY}`);
    expect(res.status).toBe(200);
    expect(ids(res.body.data.assignedProjects[0].projectData.MaterialAvailable)).toEqual([IN_STOCK]);
  });

  it("/api/analytics leaves them out, and out of its totals", async () => {
    const res = await call(getAnalytics, "GET", `/api/analytics?clientId=${COMPANY}`);
    expect(ids(res.body.data.projects[0].MaterialAvailable)).toEqual([IN_STOCK]);
    // 10 bags × ₹350 in stock + ₹20,000 of sand used, as before the batches were kept
    expect(res.body.data.analytics.totalMaterialCost).toBe(3500 + 20000);
    expect(res.body.data.analytics.materialStats.lowStockItems).toBe(0);
  });
});

it("the material schema keeps billAmount (a field missing from the schema is dropped)", async () => {
  await Projects.updateOne(
    { _id: SITE_A },
    { $set: { "MaterialAvailable.$[b].billAmount": 35000 } },
    { arrayFilters: [{ "b._id": new Types.ObjectId(IN_STOCK) }] }
  );
  const project: any = await Projects.findById(SITE_A);
  expect(project.MaterialAvailable.find((m: any) => String(m._id) === IN_STOCK).billAmount).toBe(35000);
});
