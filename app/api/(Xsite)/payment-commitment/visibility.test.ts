/* eslint-disable @typescript-eslint/no-explicit-any -- route answers */
// Group A follow-up (item 2): promises show amounts only to those the permission table allows.
jest.mock("@/lib/db", () => ({ __esModule: true, default: jest.fn(async () => undefined) }));
const mockSession = { current: null as any };
jest.mock("@/lib/auth", () => ({
  ...jest.requireActual("@/lib/auth"),
  checkValidClient: jest.fn(async () => mockSession.current),
}));
jest.mock("@/lib/auth/session", () => ({
  ...jest.requireActual("@/lib/auth/session"),
  scopeAccessError: async () => null,
  recordAccessError: async () => null,
}));

import mongoose, { Types } from "mongoose";
import { GET } from "./route";
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import { COMPANY, SITE_A, SITE_B, call, ownerSession } from "@/lib/testing/materialHarness";

jest.setTimeout(60_000);

const RAVI = "64b000000000000000000c61"; // contractor on Site A and Site B
const MEENA = "64b000000000000000000c62"; // plain staff
const ANIL = "64b000000000000000000c63"; // manageContractors
const SUNIL = "64b000000000000000000c64"; // partner on Site A
const RAVI_A = "64b000000000000000000c71";
const SUNIL_A = "64b000000000000000000c72";
const RAVI_B = "64b000000000000000000c73";
const CEMENT_A = "64b000000000000000000e81";
const SAND_B = "64b000000000000000000e82";

const staffSession = (id: string) => ({
  kind: "user" as const, loginUserId: `${id.slice(0, -2)}99`, email: `${id}@build.in`, userType: "staff",
  userId: id, role: "site-engineer", clientIds: [COMPANY], vendorId: null,
});
const promise = (entityType: string, entityId: string, projectId: string) => ({
  clientId: new Types.ObjectId(COMPANY), projectId: new Types.ObjectId(projectId), projectName: "x",
  entityType, entityId: new Types.ObjectId(entityId), entityLabel: entityId, amountDue: 1000, totalCost: 1000,
  commitmentDate: new Date("2026-12-30"), status: "pending", history: [],
});
const ids = (res: any) => (Array.isArray(res.body.data) ? res.body.data : [res.body.data]).filter(Boolean).map((r: any) => String(r.entityId)).sort();
const as = (s: any) => (mockSession.current = s);

beforeAll(async () => {
  for (const level of ["log", "warn", "error", "info"] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  await startTestDatabase();
});
afterAll(stopTestDatabase);
beforeEach(async () => {
  await clearTestDatabase();
  await mongoose.connection.collection("staffs").insertMany([
    { _id: new Types.ObjectId(RAVI), permissions: ["contractor"] },
    { _id: new Types.ObjectId(MEENA), permissions: ["addMaterial"] },
    { _id: new Types.ObjectId(ANIL), permissions: ["manageContractors"] },
    { _id: new Types.ObjectId(SUNIL), permissions: [] },
  ]);
  await mongoose.connection.collection("contractors").insertMany([
    { _id: new Types.ObjectId(RAVI_A), projectId: new Types.ObjectId(SITE_A), staffId: new Types.ObjectId(RAVI) },
    { _id: new Types.ObjectId(SUNIL_A), projectId: new Types.ObjectId(SITE_A), staffId: new Types.ObjectId(SUNIL) },
    { _id: new Types.ObjectId(RAVI_B), projectId: new Types.ObjectId(SITE_B), staffId: new Types.ObjectId(RAVI) },
  ]);
  await mongoose.connection.collection("partnerships").insertOne({
    projectId: new Types.ObjectId(SITE_A), clientId: new Types.ObjectId(COMPANY), name: "P", status: "active",
    partners: [{ partnerId: SUNIL, partnerType: "staff", name: "Sunil", sharePercent: 50, status: "active" }],
  });
  await mongoose.connection.collection("paymentcommitments").insertMany([
    promise("contractor", RAVI_A, SITE_A),
    promise("contractor", SUNIL_A, SITE_A),
    promise("contractor", RAVI_B, SITE_B),
    promise("material", CEMENT_A, SITE_A),
    promise("material", SAND_B, SITE_B),
  ]);
});

const company = () => call(GET, "GET", `/api/payment-commitment?clientId=${COMPANY}`);
const site = (projectId: string) => call(GET, "GET", `/api/payment-commitment?projectId=${projectId}`);

describe("list for the company", () => {
  it.each([
    ["the owner: everything", () => ownerSession, [RAVI_A, SUNIL_A, RAVI_B, CEMENT_A, SAND_B]],
    ["a partner: everything on his site", () => staffSession(SUNIL), [RAVI_A, SUNIL_A, CEMENT_A]],
    ["staff with manageContractors: every contract, no material", () => staffSession(ANIL), [RAVI_A, SUNIL_A, RAVI_B]],
    ["a contractor: only his own contracts", () => staffSession(RAVI), [RAVI_A, RAVI_B]],
    ["other staff: nothing", () => staffSession(MEENA), []],
  ])("%s", async (_label, session, expected) => {
    as(session());
    const res = await company();
    expect(res.status).toBe(200);
    expect(ids(res)).toEqual([...expected].sort());
  });
});

it("list for a site follows the same rule", async () => {
  as(staffSession(RAVI));
  expect(ids(await site(SITE_A))).toEqual([RAVI_A]);
  as(staffSession(ANIL));
  expect(ids(await site(SITE_B))).toEqual([RAVI_B]);
  as(staffSession(SUNIL));
  expect(ids(await site(SITE_B))).toEqual([]);
});

it("one promise by entity or by id: refused when he may not see it", async () => {
  as(staffSession(RAVI));
  expect(ids(await call(GET, "GET", `/api/payment-commitment?entityType=contractor&entityId=${RAVI_A}`))).toEqual([RAVI_A]);
  expect((await call(GET, "GET", `/api/payment-commitment?entityType=contractor&entityId=${SUNIL_A}`)).status).toBe(403);
  expect((await call(GET, "GET", `/api/payment-commitment?entityType=material&entityId=${CEMENT_A}`)).status).toBe(403);

  const row: any = await mongoose.connection.collection("paymentcommitments").findOne({ entityId: new Types.ObjectId(CEMENT_A) });
  as(staffSession(ANIL));
  expect((await call(GET, "GET", `/api/payment-commitment?commitmentId=${row._id}`)).status).toBe(403);
  as(staffSession(SUNIL));
  expect((await call(GET, "GET", `/api/payment-commitment?commitmentId=${row._id}`)).status).toBe(200);
});
