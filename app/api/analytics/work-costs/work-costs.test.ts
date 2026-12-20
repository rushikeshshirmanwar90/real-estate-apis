/* eslint-disable @typescript-eslint/no-explicit-any -- route answers */
// Insights: a project's contractor works (contract types), then one work's material, bills and attendance.
// Every rupee shows once, and only the owner, an admin or a partner sees it.
jest.mock("@/lib/db", () => ({ __esModule: true, default: jest.fn(async () => undefined) }));
jest.mock("@/lib/utils/redis-helpers", () => jest.requireActual("@/lib/testing/materialHarness").fakeRedisHelpers);
const mockSession = { current: null as any };
jest.mock("@/lib/auth", () => ({
  ...jest.requireActual("@/lib/auth"),
  checkValidClient: jest.fn(async () => mockSession.current),
}));
jest.mock("@/lib/auth/session", () => ({
  ...jest.requireActual("@/lib/auth/session"),
  projectAccessError: async () => null,
}));

import mongoose, { Types } from "mongoose";
import { GET } from "./route";
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import { COMPANY, SITE_A, call, ownerSession, seedProject } from "@/lib/testing/materialHarness";

jest.setTimeout(60_000);

const RAVI = "64b000000000000000000c61";
const SURESH = "64b000000000000000000c62";
const MOHAN = "64b000000000000000000c63";
const SLAB = "64b000000000000000000f01";
const col = (n: string) => mongoose.connection.collection(n);
const oid = () => new Types.ObjectId();
const PLASTER = oid();
const TILES = oid();
const RAVI_CONTRACT = oid();
const MOHAN_CONTRACT = oid();
const SURESH_CONTRACT = oid();
const CIVIL = "Civil / Structural Works";
const FINISHING = "Finishing Works";

const get = (work?: string) =>
  call(GET, "GET", `/api/analytics/work-costs?projectId=${SITE_A}${work ? `&work=${encodeURIComponent(work)}` : ""}`);
const usage = (name: string, qnt: number, rate: number, work?: Record<string, unknown>) => ({
  _id: oid(), name, unit: "bag", qnt, perUnitCost: rate, totalCost: qnt * rate, miniSectionId: SLAB,
  addedAt: new Date("2026-12-10T10:00:00Z"), ...(work ? { work } : {}),
});
const onContract = (contractId: Types.ObjectId, name: string) => ({ type: "contract", contractId: String(contractId), name });
const item = (workItemId: Types.ObjectId, name: string, amount: number) => ({ workItemId, name, amount });
const bill = (items: any[], extra: Record<string, unknown> = {}) => ({
  _id: oid(), kind: "work", projectId: new Types.ObjectId(SITE_A), contractId: RAVI_CONTRACT, status: "open",
  billDate: new Date("2026-12-05"), items, total: items.reduce((s, i) => s + i.amount, 0), discount: 0, held: 0, paid: 0, ...extra,
});
const labor = (totalCost: number, extra: Record<string, unknown> = {}) => ({
  _id: oid(), type: "Painter", category: FINISHING, count: 1, perLaborCost: totalCost, totalCost, status: "active",
  addedAt: new Date("2026-12-09T10:00:00Z"), ...extra,
});

beforeAll(async () => {
  for (const level of ["log", "warn", "error", "info"] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  await startTestDatabase();
});
afterAll(stopTestDatabase);
beforeEach(async () => {
  await clearTestDatabase();
  mockSession.current = ownerSession;
  await seedProject(SITE_A, {
    batches: [{ _id: "64b000000000000000000e01", qnt: 10, perUnitCost: 100 }] as any,
    used: [
      usage("Cement", 10, 350, onContract(RAVI_CONTRACT, "Plaster")),
      usage("Paint", 5, 100, onContract(SURESH_CONTRACT, FINISHING)),
      usage("Sand", 4, 50, { type: "other", name: "Plaster" }),
      usage("Cement", 2, 350),
    ],
  });
  await col("projects").updateOne({ _id: new Types.ObjectId(SITE_A) }, {
    $set: {
      Labors: [
        labor(700, { addedBy: SURESH }), // Suresh's old contract
        labor(300, { addedBy: RAVI, category: CIVIL }), // before Ravi had rates
        labor(0, { addedBy: RAVI, category: CIVIL, count: 4, skillLevel: "unskilled" }), // attendance only
        labor(500), // the team's, under a work that has a contractor
        labor(200, { category: "Electrical Works" }), // the team's, no contractor for it
        labor(999, { status: "cancelled" }),
      ],
    },
  });
  await col("minisections").insertOne({ _id: new Types.ObjectId(SLAB), name: "Slab 1" });
  for (const [id, firstName] of [[RAVI, "Ravi"], [SURESH, "Suresh"], [MOHAN, "Mohan"]]) {
    await col("staffs").insertOne({ _id: new Types.ObjectId(id), firstName, lastName: "K", email: `${firstName}@build.in` });
  }
  const contract = { projectId: new Types.ObjectId(SITE_A), status: "active", sectionIds: [], payments: [], totalPaid: 0, usedAmount: 0 };
  await col("contractors").insertMany([
    {
      ...contract, _id: RAVI_CONTRACT, staffId: new Types.ObjectId(RAVI), contractType: CIVIL, totalAmount: 5000,
      usedAmount: 300, totalPaid: 400, payments: [{ amount: 400, paymentType: "weekly", paymentDate: new Date("2026-12-06") }],
      workItems: [
        { _id: PLASTER, name: "Plaster", unit: "sqft", rate: 1000, qty: 300, amount: 300000, isActive: true },
        { _id: TILES, name: "Tiles", unit: "sqft", rate: 1000, qty: 200, amount: 200000, isActive: true },
      ],
    },
    {
      ...contract, _id: MOHAN_CONTRACT, staffId: new Types.ObjectId(MOHAN), contractType: CIVIL, totalAmount: 1000,
      workItems: [{ _id: oid(), name: "Brickwork", unit: "sqft", rate: 100, qty: 1000, amount: 100000, isActive: true }],
    },
    {
      ...contract, _id: SURESH_CONTRACT, staffId: new Types.ObjectId(SURESH), contractType: FINISHING, totalAmount: 2000,
      usedAmount: 700, totalPaid: 900, payments: [{ amount: 900, paymentType: "advance", paymentDate: new Date("2026-12-02") }], workItems: [],
    },
  ]);
  await col("bills").insertMany([
    bill([item(PLASTER, "Plaster", 60000), item(TILES, "Tiles", 30000)], { discount: 1000 }),
    bill([item(PLASTER, "Plaster", 80000)], { status: "submitted" }),
    bill([item(PLASTER, "Plaster", 70000)], { status: "rejected" }),
    bill([item(PLASTER, "Plaster", 30000)], { sourceKey: "migrate:contract:1" }),
    bill([item(PLASTER, "Plaster", 5000)], { status: "void" }),
    bill([item(oid(), "Brickwork", 10000)], { contractId: MOHAN_CONTRACT, status: "paid", paid: 10000 }),
  ]);
  await col("equipment").insertMany([
    { projectId: new Types.ObjectId(SITE_A), totalCost: 250, status: "active" },
    { projectId: new Types.ObjectId(SITE_A), totalCost: 80, status: "cancelled" },
  ]);
  await col("othercosts").insertMany([
    { projectId: new Types.ObjectId(SITE_A), title: "Tea", amount: 120, status: "active" },
    { projectId: new Types.ObjectId(SITE_A), title: "Old", amount: 60, status: "cancelled" },
  ]);
});

const find = (list: any[], name: string) => list.find((x) => x.name === name);

test("list: one row for each work type, the money outside any work apart, nothing twice", async () => {
  const { status, body } = await get();
  expect(status).toBe(200);
  const d = body.data;
  expect(d.works.map((w: any) => w.name)).toEqual([CIVIL, FINISHING]);
  const civil = find(d.works, CIVIL);
  // bills: 89000 (discount off, waiting/rejected/void/opening out) + Mohan's 10000; labour logged earlier 30000
  expect(civil).toMatchObject({ material: 350000, contractorCost: 129000, teamLabour: 0, total: 479000 });
  expect([...civil.contractors].sort()).toEqual(["Mohan K", "Ravi K"]);
  // old contract: never below what was paid
  expect(find(d.works, FINISHING)).toMatchObject({ material: 50000, contractorCost: 90000, teamLabour: 50000, total: 190000 });
  expect(d.rest).toMatchObject({ stock: 100000, equipment: 25000, otherCost: 12000, labour: 20000 });
  expect(d.rest.noWork.total).toBe(90000);
  expect(find(d.rest.noWork.materials, "Cement")).toMatchObject({ qty: 2, cost: 70000 });
  expect(d.total).toBe(d.works.reduce((s: number, w: any) => s + w.total, 0) + d.rest.total);
  expect(d.total).toBe(916000);
});

test("one work: material with date and area, each contractor's bills, paid, due and attendance", async () => {
  const d = (await get("civil / structural works")).body.data;
  expect(d).toMatchObject({ name: CIVIL, material: 350000, total: 479000 });
  expect(d.materials).toEqual([
    { name: "Cement", unit: "bag", qty: 10, cost: 350000, uses: [{ date: "2026-12-10T10:00:00.000Z", area: "Slab 1", item: "Plaster", qty: 10, cost: 350000 }] },
  ]);
  const ravi = find(d.contractors, "Ravi K");
  expect(ravi).toMatchObject({ hasRates: true, contract: 500000, approved: 120000, paid: 40000, waiting: 80000, labour: 30000, cost: 119000 });
  expect(ravi.bills.map((b: any) => [b.status, b.amount, b.opening]).sort()).toEqual([
    ["approved", 30000, true], ["approved", 90000, false], ["rejected", 70000, false], ["waiting", 80000, false],
  ]);
  expect(ravi.payments).toEqual([]);
  // attendance: head counts only under a contract with rates
  expect(ravi.attendance.map((e: any) => [e.count, e.amountHidden])).toEqual([[1, true], [4, true]]);
  expect(find(d.contractors, "Mohan K")).toMatchObject({ cost: 10000, due: 0, attendance: [] });
  expect(d.teamAttendance).toEqual([]);
});

test("a work without rates: payments and labour amounts, and the team's labour marked apart", async () => {
  const d = (await get("finishing works")).body.data;
  const suresh = find(d.contractors, "Suresh K");
  expect(suresh).toMatchObject({ hasRates: false, contract: 200000, approved: null, paid: 90000, due: 0, labour: 70000, cost: 90000, bills: [] });
  expect(suresh.payments).toEqual([{ date: "2026-12-02T00:00:00.000Z", amount: 90000, type: "advance" }]);
  expect(suresh.attendance.map((e: any) => [e.totalCost, e.amountHidden])).toEqual([[700, false]]);
  expect(d.teamAttendance.map((e: any) => e.totalCost)).toEqual([500]);
});

test("an unknown work is not found", async () => {
  expect((await get("painting")).status).toBe(404);
});

test("other staff, a contractor included, are refused", async () => {
  mockSession.current = {
    kind: "user", loginUserId: "x", email: "r@build.in", userType: "staff", userId: RAVI, role: "site-engineer", clientIds: [COMPANY], vendorId: null,
  };
  expect((await get()).status).toBe(403);
  expect((await get("finishing works")).status).toBe(403);
});
