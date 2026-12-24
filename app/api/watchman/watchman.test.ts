/* eslint-disable @typescript-eslint/no-explicit-any -- route answers */
// A watchman's salary is an other cost of the project, so it must reach Spent and stay linked.
jest.mock("@/lib/db", () => ({ __esModule: true, default: jest.fn(async () => undefined) }));
jest.mock("@/lib/utils/redis-helpers", () => jest.requireActual("@/lib/testing/materialHarness").fakeRedisHelpers);
const mockSession = { current: null as any };
jest.mock("@/lib/auth", () => ({
  ...jest.requireActual("@/lib/auth"),
  checkValidClient: jest.fn(async () => mockSession.current),
}));

import mongoose, { Types } from "mongoose";
import { GET, PATCH, POST } from "./route";
import { POST as addCost } from "../otherCost/route";
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import { SITE_A, SITE_B, call, ownerSession, seedProject } from "@/lib/testing/materialHarness";

jest.setTimeout(60_000);

const projects = () => mongoose.connection.collection("projects");
const spent = async () => ((await projects().findOne({ _id: new Types.ObjectId(SITE_A) })) as any).spent ?? 0;
const add = (extra: Record<string, unknown> = {}) =>
  call(POST, "POST", "/api/watchman", { projectId: SITE_A, name: "Ramesh", phone: "9876543210", monthlySalary: 12000, ...extra });
const list = async (site = SITE_A) => (await call(GET, "GET", `/api/watchman?projectId=${site}`)).body.data as any[];
const pay = (entry: Record<string, unknown>, site = SITE_A) =>
  call(addCost, "POST", "/api/otherCost", {
    entityType: "project", entityId: site, otherCostEntries: [{ name: "Watchman salary - Ramesh", amount: 5000, salaryMonth: "2026-12", ...entry }],
  });

beforeAll(async () => {
  for (const level of ["log", "warn", "error", "info"] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  await startTestDatabase();
});
afterAll(stopTestDatabase);
beforeEach(async () => {
  await clearTestDatabase();
  mockSession.current = ownerSession;
  await seedProject(SITE_A);
  await seedProject(SITE_B);
});

it("adds, lists, edits and retires a watchman", async () => {
  const added = await add();
  expect(added.status).toBe(201);
  const watchmanId = added.body.data._id;
  expect((await call(PATCH, "PATCH", "/api/watchman", { watchmanId, monthlySalary: 13000, phone: "", active: false })).status).toBe(200);
  const [w] = await list();
  expect([w.name, w.phone, w.monthlySalary, w.active, w.payments]).toEqual(["Ramesh", undefined, 13000, false, []]);
  expect(await list(SITE_B)).toEqual([]);
});

it("rejects a missing name, a bad phone and a bad salary", async () => {
  for (const bad of [{ name: " " }, { phone: "123" }, { monthlySalary: 0 }, { monthlySalary: "12000" }, { projectId: "x" }]) {
    expect((await add(bad)).status).toBe(400);
  }
});

it("counts a salary payment in Spent and lists it under the watchman", async () => {
  const watchmanId = (await add()).body.data._id;
  const before = await spent();
  expect((await pay({ watchmanId })).status).toBe(201);
  expect(await spent()).toBe(before + 5000);
  expect((await list())[0].payments.map((p: any) => [p.amount, p.salaryMonth])).toEqual([[5000, "2026-12"]]);
});

it("refuses a salary for another project's watchman or without a month, and spends nothing", async () => {
  const watchmanId = (await add()).body.data._id;
  const before = await spent();
  expect((await pay({ watchmanId }, SITE_B)).status).toBe(400);
  expect((await pay({ watchmanId, salaryMonth: "2026-13" })).status).toBe(400);
  expect((await pay({ watchmanId: "nope" })).status).toBe(400);
  expect(await spent()).toBe(before);
});

it("keeps other companies out", async () => {
  const watchmanId = (await add()).body.data._id;
  mockSession.current = { ...ownerSession, clientIds: ["64b000000000000000000a99"] };
  expect((await call(GET, "GET", `/api/watchman?projectId=${SITE_A}`)).status).toBe(403);
  expect((await add()).status).toBe(403);
  expect((await call(PATCH, "PATCH", "/api/watchman", { watchmanId, active: false })).status).toBe(403);
});
