/* eslint-disable @typescript-eslint/no-explicit-any -- route answers */
// Step 3B paging: the app loads every page of GET /api/material and GET /api/material-usage.
// Items with the same date must keep one order across pages (date, then _id), so no item
// is skipped or sent twice when the app joins the pages.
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
import { GET as listUsage } from "../material-usage/route";
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import { COMPANY, SITE_A, cacheStore, call, seedProject } from "@/lib/testing/materialHarness";

jest.setTimeout(60_000);

const SAME_DATE = new Date("2026-12-01T10:00:00.000Z");
const LATER = new Date("2026-12-05T10:00:00.000Z");
const COUNT = 12;
const PAGE = 5;

// ids 01..12, stored in a shuffled order so insertion order isn't the _id order
const idOf = (n: number) => `64b0000000000000000010${String(n).padStart(2, "0")}`;
const SHUFFLED = [7, 2, 11, 5, 1, 9, 12, 3, 8, 6, 10, 4];
const LATER_ID = "64b000000000000000001099";

const ascIds = Array.from({ length: COUNT }, (_, i) => idOf(i + 1));

beforeAll(async () => {
  for (const level of ["log", "warn", "error"] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  await startTestDatabase();
});
afterAll(stopTestDatabase);
beforeEach(async () => {
  await clearTestDatabase();
  cacheStore.clear();
  await seedProject(SITE_A);
  const stock = SHUFFLED.map((n) => ({
    _id: new Types.ObjectId(idOf(n)),
    name: "Cement",
    unit: "bags",
    specs: {},
    qnt: 10,
    perUnitCost: 350,
    totalCost: 3500,
    createdAt: SAME_DATE,
  }));
  const used = SHUFFLED.map((n) => ({
    _id: new Types.ObjectId(idOf(n)),
    name: "Cement",
    unit: "bags",
    specs: {},
    qnt: 1,
    perUnitCost: 350,
    totalCost: 350,
    sectionId: "s1",
    createdAt: SAME_DATE,
  }));
  // One newer item, so the date still sorts first
  stock.push({ ...stock[0], _id: new Types.ObjectId(LATER_ID), createdAt: LATER });
  used.push({ ...used[0], _id: new Types.ObjectId(LATER_ID), createdAt: LATER });
  await mongoose.connection
    .collection("projects")
    .updateOne({ _id: new Types.ObjectId(SITE_A) }, { $set: { MaterialAvailable: stock, MaterialUsed: used } });
});

type Lister = typeof listMaterial;
const routes: [string, Lister, string, string][] = [
  ["GET /api/material", listMaterial, "/api/material", "MaterialAvailable"],
  ["GET /api/material-usage", listUsage as Lister, "/api/material-usage", "MaterialUsed"],
];

describe.each(routes)("%s pages with items of the same date", (_name, route, path, key) => {
  const page = async (n: number, order: "asc" | "desc") => {
    const res = await call(
      route,
      "GET",
      `${path}?projectId=${SITE_A}&clientId=${COMPANY}&page=${n}&limit=${PAGE}&sortBy=createdAt&sortOrder=${order}`
    );
    expect(res.status).toBe(200);
    return { ids: (res.body[key] || []).map((m: any) => String(m._id)), pagination: res.body.pagination };
  };
  const allPages = async (order: "asc" | "desc") => {
    const out: string[] = [];
    for (let n = 1; n <= 3; n++) out.push(...(await page(n, order)).ids);
    return out;
  };

  it("newest first: date, then _id, every item once", async () => {
    const ids = await allPages("desc");
    expect(ids).toEqual([LATER_ID, ...[...ascIds].reverse()]);
    expect(new Set(ids).size).toBe(COUNT + 1);
  });

  it("oldest first: date, then _id, every item once", async () => {
    const ids = await allPages("asc");
    expect(ids).toEqual([...ascIds, LATER_ID]);
  });

  it("the same page twice gives the same items (cache cleared in between)", async () => {
    const first = await page(2, "desc");
    cacheStore.clear();
    const again = await page(2, "desc");
    expect(again.ids).toEqual(first.ids);
    expect(first.pagination.totalItems).toBe(COUNT + 1);
    expect(first.pagination.hasNextPage).toBe(true);
  });
});
