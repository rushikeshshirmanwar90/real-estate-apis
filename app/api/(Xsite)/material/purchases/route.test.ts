/* eslint-disable @typescript-eslint/no-explicit-any -- route answers */
// Step 6: GET /api/material/purchases, one material's vendors with amounts.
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
  scopeAccessError: async () => null,
}));

import mongoose, { Types } from "mongoose";
import { GET } from "./route";
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import { COMPANY, SITE_A, SITE_B, call, ownerSession, seedProject } from "@/lib/testing/materialHarness";

jest.setTimeout(60_000);

const MEENA = "64b000000000000000000c62"; // site engineer
const RAVI = "64b000000000000000000c61"; // a contractor
const SUNIL = "64b000000000000000000c64"; // active partner on Site A
const SHREE_BATCH = "64b000000000000000000d01";
const staffSession = (id: string) => ({
  kind: "user" as const,
  loginUserId: `${id.slice(0, -2)}99`,
  email: `${id}@build.in`,
  userType: "staff",
  userId: id,
  role: "site-engineer",
  clientIds: [COMPANY],
  vendorId: null,
});
const as = (s: any) => {
  mockSession.current = s;
};
const SPECS = encodeURIComponent(JSON.stringify({ grade: "OPC 53" }));
const get = (extra = "", project = SITE_A) =>
  call(GET, "GET", `/api/material/purchases?clientId=${COMPANY}&projectId=${project}&name=Cement&unit=bags&specs=${SPECS}${extra}`);

const line = (vendor: string, qnt: number, rate: number, extra: Record<string, unknown> = {}) => ({
  name: "Cement", unit: "bags", specs: { grade: "OPC 53" }, contractor_name: vendor, qnt, perUnitCost: rate, totalCost: qnt * rate, ...extra,
});

beforeAll(async () => {
  for (const level of ["log", "warn", "error", "info"] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  await startTestDatabase();
});
afterAll(stopTestDatabase);
beforeEach(async () => {
  await clearTestDatabase();
  as(ownerSession);
  const specs = { grade: "OPC 53" };
  // All 150 bags used: 0 left, money still owed (stock kept at 0 with its payment status)
  await seedProject(SITE_A, {
    batches: [
      { _id: SHREE_BATCH, specs, qnt: 0, perUnitCost: 350, totalCost: 35000, contractor_name: "Shree Traders", paymentStatus: "partial", amountPaid: 20000 },
      { specs, qnt: 0, perUnitCost: 360, totalCost: 18000, contractor_name: "Patil Cement", paymentStatus: "full", amountPaid: 18000 },
    ],
  });
  await seedProject(SITE_B);
  const activity = (projectId: string, materials: any[], date: string) => ({
    clientId: COMPANY, projectId, activity: "imported", date, materials, user: { userId: "u1", fullName: "Owner" },
  });
  await mongoose.connection.collection("materialactivities").insertMany([
    activity(SITE_A, [line("Shree Traders", 100, 350, { billImages: [{ url: "https://x/b1.jpg" }] })], "2026-12-02T08:00:00.000Z"),
    activity(SITE_A, [line("Patil Cement", 50, 360)], "2026-12-09T08:00:00.000Z"),
    activity(SITE_A, [{ ...line("Shree Traders", 5, 900), name: "Sand" }], "2026-12-10T08:00:00.000Z"),
    { ...activity(SITE_A, [line("Shree Traders", 7, 350)], "2026-12-11T08:00:00.000Z"), activity: "used" },
    activity(SITE_B, [line("Other Site Vendor", 9, 400)], "2026-12-11T08:00:00.000Z"),
  ]);
  await mongoose.connection.collection("paymentcommitments").insertOne({
    clientId: new Types.ObjectId(COMPANY), projectId: new Types.ObjectId(SITE_A), entityType: "material",
    entityId: new Types.ObjectId(SHREE_BATCH), entityLabel: "Cement", vendorName: "Shree Traders", amountDue: 15000, totalCost: 35000,
    commitmentDate: new Date("2026-12-30T00:00:00.000Z"), status: "pending",
  });
  await mongoose.connection.collection("staffs").insertMany(
    [RAVI, MEENA, SUNIL].map((id) => ({ _id: new Types.ObjectId(id), firstName: id, lastName: "K", email: `${id}@build.in`, permissions: [] }))
  );
  await mongoose.connection.collection("contractors").insertOne({
    _id: new Types.ObjectId(), projectId: new Types.ObjectId(SITE_A), staffId: new Types.ObjectId(RAVI), contractType: "Civil Work", totalAmount: 1000, status: "active",
  });
  await mongoose.connection.collection("partnerships").insertOne({
    projectId: new Types.ObjectId(SITE_A), clientId: new Types.ObjectId(COMPANY), name: "Site A partners", status: "active",
    partners: [{ partnerId: SUNIL, partnerType: "staff", name: "Sunil", sharePercent: 50, status: "active" }],
  });
});

describe("the cement example", () => {
  it("gives the owner 2 vendors and ₹53,000 with all the stock used", async () => {
    const r = await get();
    expect(r.status).toBe(200);
    expect(r.body.data.totals).toEqual({ vendors: 2, qty: 150, amount: 5300000, paid: 3800000, due: 1500000 });
    const [shree, patil] = r.body.data.vendors;
    expect(shree).toMatchObject({ name: "Shree Traders", qty: 100, paid: 2000000, due: 1500000, payBy: "2026-12-30", lastBoughtAt: "2026-12-02" });
    expect(shree.purchases[0]).toMatchObject({ date: "2026-12-02", qty: 100, rate: 35000, amount: 3500000, photos: ["https://x/b1.jpg"] });
    expect(patil).toMatchObject({ name: "Patil Cement", paid: 1800000, due: 0, payBy: null });
  });
  it("reads only the asked site, material and 'imported' entries", async () => {
    const r = await get("", SITE_B);
    expect(r.body.data.vendors.map((v: any) => v.name)).toEqual(["Other Site Vendor"]);
    expect(r.body.data.vendors[0].paid).toBeNull(); // no stock batch: not known, never 0
  });
});

describe("who sees what", () => {
  it("an active partner on the site sees the amounts", async () => {
    as(staffSession(SUNIL));
    expect((await get()).body.data.totals.amount).toBe(5300000);
  });
  it("other staff see vendor names and quantities only", async () => {
    as(staffSession(MEENA));
    const r = await get();
    expect(r.status).toBe(200);
    expect(r.body.data.amountsHidden).toBe(true);
    expect(r.body.data.vendors.map((v: any) => [v.name, v.qty])).toEqual([["Shree Traders", 100], ["Patil Cement", 50]]);
    expect(JSON.stringify({ ...r.body.data, amountsHidden: undefined })).not.toMatch(/amount|paid|due|rate|payBy|photos|b1\.jpg|35000|2026-12-30/i);
  });
  it("a contractor and a shop are refused", async () => {
    as(staffSession(RAVI));
    expect((await get()).status).toBe(403);
    as({ ...ownerSession, userType: "vendor", vendorId: "64b000000000000000000a99" });
    expect((await get()).status).toBe(403);
  });
});

describe("the request", () => {
  it("needs a name, a unit and valid ids and specs", async () => {
    expect((await call(GET, "GET", `/api/material/purchases?clientId=${COMPANY}&projectId=${SITE_A}&unit=bags`)).status).toBe(400);
    expect((await call(GET, "GET", `/api/material/purchases?clientId=${COMPANY}&projectId=${SITE_A}&name=Cement`)).status).toBe(400);
    expect((await call(GET, "GET", `/api/material/purchases?clientId=bad&projectId=${SITE_A}&name=Cement&unit=bags`)).status).toBe(400);
    expect((await call(GET, "GET", `/api/material/purchases?clientId=${COMPANY}&projectId=${SITE_A}&name=Cement&unit=bags&specs={bad`)).status).toBe(400);
  });
  it("answers 404 for a site that isn't in the company", async () => {
    expect((await call(GET, "GET", `/api/material/purchases?clientId=64b000000000000000000a02&projectId=${SITE_A}&name=Cement&unit=bags`)).status).toBe(404);
  });
});
