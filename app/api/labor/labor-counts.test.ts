/* eslint-disable @typescript-eslint/no-explicit-any -- route answers */
// A contractor with works logs labor as counts only; the money comes from approved work bills, which add to Spent.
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
  recordAccessError: async () => null,
  docAccessError: async () => null,
  clientAccessError: () => null,
  staffAccessError: async () => null,
}));

import mongoose, { Types } from "mongoose";
import { GET, POST, PUT } from "./route";
import { POST as assign } from "../contractor/route";
import { POST as sendBill } from "../contractor/[id]/bills/route";
import { PATCH as answerBill } from "../contractor/[id]/bills/[billId]/route";
import { POST as discount } from "../bills/[id]/discount/route";
import { POST as syncCosts } from "../equipment/sync-project-costs/route";
import { GET as workCosts } from "../contractor/costs/route";
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import { COMPANY, SITE_A, call, ownerSession, seedProject } from "@/lib/testing/materialHarness";

jest.setTimeout(60_000);

const RAVI = "64b000000000000000000c61";
const ADMIN = "64b000000000000000000a01";
const CIVIL = "Civil / Structural Works";
const col = (name: string) => mongoose.connection.collection(name);
const spent = async () => ((await col("projects").findOne({ _id: new Types.ObjectId(SITE_A) })) as any).spent ?? 0;

const addLabor = async (addedBy: string, entry: Record<string, unknown> = {}) => {
  const res = await call(POST, "POST", "/api/labor", {
    entityType: "project", entityId: SITE_A, addedBy,
    laborEntries: [{ type: "Mason (Raj Mistri)", category: CIVIL, skillLevel: "skilled", description: "", count: 4, perLaborCost: 800, totalCost: 3200, ...entry }],
  });
  return res;
};
const stored = async () => (await col("labors").find({}).sort({ _id: 1 }).toArray()) as any[];
const list = async () => (await call(GET, "GET", `/api/labor?projectId=${SITE_A}`)).body.data.laborEntries as any[];
const contract = async (extra: Record<string, unknown>) =>
  (await call(assign, "POST", "/api/contractor", { projectId: SITE_A, staffId: RAVI, contractType: CIVIL, ...extra })).body.data._id as string;
const withWorks = () => contract({ workItems: [{ name: "Slab", unit: "sqft", rate: 18000, qty: 5000 }] });

/** A ₹18,000 work bill, sent and approved */
const approvedBill = async (contractId: string) => {
  const slab = String(((await col("contractors").findOne({ _id: new Types.ObjectId(contractId) })) as any).workItems[0]._id);
  const sent = await call(sendBill, "POST", `/api/contractor/${contractId}/bills`, { items: [{ workItemId: slab, amount: 1_800_000 }] }, { params: Promise.resolve({ id: contractId }) });
  expect(sent.status).toBe(201);
  const billId = String(sent.body.data._id);
  const answered = await call(answerBill, "PATCH", `/api/contractor/${contractId}/bills/${billId}`, { action: "approve" }, { params: Promise.resolve({ id: contractId, billId }) });
  expect(answered.status).toBe(200);
  return billId;
};

beforeAll(async () => {
  for (const level of ["log", "warn", "error", "info"] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  await startTestDatabase();
});
afterAll(stopTestDatabase);
beforeEach(async () => {
  await clearTestDatabase();
  mockSession.current = ownerSession;
  await seedProject(SITE_A);
  await col("clients").insertOne({ _id: new Types.ObjectId(COMPANY), name: "Build Co", email: "owner@build.in" });
  await col("staffs").insertOne({
    _id: new Types.ObjectId(RAVI), firstName: "Ravi", lastName: "K", email: "r@build.in", phoneNumber: "9999999999", role: "site-engineer",
    clients: [{ clientId: COMPANY, clientName: "Build Co" }], assignedProjects: [], permissions: ["contractor"],
  });
});

describe("labor entries of a contractor with works", () => {
  it("are saved as counts: no amount, nothing added to Spent, even when an old app sends one", async () => {
    await withWorks();
    const before = await spent();
    expect((await addLabor(RAVI)).status).toBe(201);
    expect((await addLabor(RAVI, { perLaborCost: undefined, totalCost: undefined })).status).toBe(201);
    expect((await stored()).map((l) => [l.count, l.perLaborCost, l.totalCost])).toEqual([[4, 0, 0], [4, 0, 0]]);
    expect(await spent()).toBe(before);
  });

  it("an admin's entries, and a contractor without works, keep their amounts", async () => {
    await contract({ totalAmount: 50000 });
    await col("contractors").updateMany({}, { $set: { workItems: [] } });
    const before = await spent();
    await addLabor(ADMIN);
    await addLabor(RAVI);
    expect((await stored()).map((l) => l.totalCost)).toEqual([3200, 3200]);
    expect(await spent()).toBe(before + 6400);
    expect((await addLabor(ADMIN, { perLaborCost: undefined, totalCost: undefined })).status).toBe(400);
    expect((await list()).some((l) => l.amountHidden)).toBe(false);
  });

  it("an amount can't be added later by editing the entry", async () => {
    await withWorks();
    await addLabor(RAVI);
    const before = await spent();
    const project = (await col("projects").findOne({ _id: new Types.ObjectId(SITE_A) })) as any;
    const laborId = String(project.Labors[0]._id);
    await call(PUT, "PUT", "/api/labor", { entityType: "project", entityId: SITE_A, laborId, updates: { perLaborCost: 900, totalCost: 3600 } });
    expect(await spent()).toBe(before);
    expect(((await col("projects").findOne({ _id: new Types.ObjectId(SITE_A) })) as any).Labors[0].totalCost).toBe(0);
  });

  it("older entries keep their amount for totals, and are marked so screens don't show it", async () => {
    await addLabor(RAVI); // before the contract had works
    await addLabor(ADMIN);
    await withWorks();
    const entries = await list();
    expect(entries.map((l) => [l.totalCost, !!l.amountHidden]).sort()).toEqual([[3200, false], [3200, true]]);
  });
});

describe("Spent and work bills", () => {
  it("an approved bill adds its amount once; a discount takes it off again; syncing keeps it", async () => {
    const id = await withWorks();
    const before = await spent();
    const billId = await approvedBill(id);
    expect(await spent()).toBe(before + 18000);
    const off = await call(discount, "POST", `/api/bills/${billId}/discount`, { amount: 100_000, reason: "Rework" }, { params: Promise.resolve({ id: billId }) });
    expect(off.status).toBe(200);
    expect(await spent()).toBe(before + 17000);
    expect((await call(syncCosts, "POST", "/api/equipment/sync-project-costs", { projectId: SITE_A })).status).toBe(200);
    expect(await spent()).toBe(17000);
  });

  it("the opening bill of an older contract adds nothing: its labor is already in Spent", async () => {
    const id = await withWorks();
    const slab = String(((await col("contractors").findOne({ _id: new Types.ObjectId(id) })) as any).workItems[0]._id);
    const sent = await call(sendBill, "POST", `/api/contractor/${id}/bills`, { items: [{ workItemId: slab, amount: 1_800_000 }] }, { params: Promise.resolve({ id }) });
    const billId = String(sent.body.data._id);
    await col("bills").updateOne({ _id: new Types.ObjectId(billId) }, { $set: { sourceKey: `migrate:contract:${id}` } });
    const before = await spent();
    await call(answerBill, "PATCH", `/api/contractor/${id}/bills/${billId}`, { action: "approve" }, { params: Promise.resolve({ id, billId }) });
    expect(await spent()).toBe(before);
  });
});

describe("approved work bills as costs, for Insights and reports", () => {
  const costs = async () => (await call(workCosts, "GET", `/api/contractor/costs?projectId=${SITE_A}`)).body.data;
  const staff = (userId: string) => ({
    kind: "user" as const, loginUserId: ADMIN, email: "s@build.in", userType: "staff", userId, role: "site-engineer", clientIds: [COMPANY], vendorId: null,
  });

  it("lists what was approved, less discounts, and leaves out waiting and migrated bills", async () => {
    const id = await withWorks();
    expect((await costs()).costs).toEqual([]);
    const billId = await approvedBill(id);
    await call(discount, "POST", `/api/bills/${billId}/discount`, { amount: 100_000, reason: "Rework" }, { params: Promise.resolve({ id: billId }) });
    const data = await costs();
    expect(data.costs).toHaveLength(1);
    expect(data.costs[0]).toMatchObject({ kind: "work_bill", contractId: id, type: "Ravi K", category: CIVIL, totalCost: 17000, sectionId: null, works: "Slab" });
    expect(data.amountsHidden).toBe(false);

    await col("contractors").updateOne({ _id: new Types.ObjectId(id) }, { $set: { sectionIds: ["tower-a"] } });
    expect((await costs()).costs[0].sectionId).toBe("tower-a");
    await col("bills").updateOne({ _id: new Types.ObjectId(billId) }, { $set: { sourceKey: `migrate:contract:${id}` } });
    expect((await costs()).costs).toEqual([]);
  });

  it("staff without access get no amounts", async () => {
    await approvedBill(await withWorks());
    mockSession.current = staff("64b000000000000000000c99");
    expect(await costs()).toEqual({ costs: [], amountsHidden: true });
  });
});
