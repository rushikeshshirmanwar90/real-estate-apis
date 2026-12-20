/* eslint-disable @typescript-eslint/no-explicit-any -- route answers */
// Step 19: "What work is this for?" on a material usage. Only a label: it never changes stock, a bill or pay.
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
  clientAccessError: () => null,
  staffAccessError: async () => null,
}));

import mongoose, { Types } from "mongoose";
import { POST as createContract } from "./route";
import { GET as worksList } from "./works/route";
import { POST as useOne } from "../(Xsite)/material-usage/route";
import { PATCH as setWork } from "../(Xsite)/material-usage/[usageId]/work/route";
import { POST as useMany } from "../material-usage-batch/route";
import { GET as billsOf } from "./[id]/bills/route";
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import { COMPANY, SITE_A, call, ownerSession, readProject, seedProject } from "@/lib/testing/materialHarness";

jest.setTimeout(60_000);

const RAVI = "64b000000000000000000c61";
const SURESH = "64b000000000000000000c62";
const TOWER_A = "64b000000000000000000d01";
const TOWER_B = "64b000000000000000000d02";
const CEMENT = "64b000000000000000000e01";
const SAND = "64b000000000000000000e02";
const as = (s: any) => {
  mockSession.current = s;
};
const staffSession = (id: string) => ({
  kind: "user" as const, loginUserId: `${id.slice(0, -2)}99`, email: `${id}@build.in`, userType: "staff",
  userId: id, role: "site-engineer", clientIds: [COMPANY], vendorId: null,
});
const col = (n: string) => mongoose.connection.collection(n);
let ravi = "";
let plaster = "";
let sureshContract = "";

const mkContract = (staffId: string, sectionIds: string[], workItems: any[], contractType = "Civil Work") =>
  call(createContract, "POST", "/api/contractor", { projectId: SITE_A, staffId, contractType, sectionIds, sectionId: sectionIds[0], workItems });
const list = (sectionId: string) => call(worksList, "GET", `/api/contractor/works?clientId=${COMPANY}&projectId=${SITE_A}&sectionId=${sectionId}`);
const one = (extra: Record<string, unknown> = {}) =>
  call(useOne, "POST", "/api/material-usage", { projectId: SITE_A, materialId: CEMENT, qnt: 10, sectionId: TOWER_A, ...extra });
const many = (extra: Record<string, unknown> = {}, usages?: any[]) =>
  call(useMany, "POST", "/api/material-usage-batch", {
    projectId: SITE_A, clientId: COMPANY, sectionId: TOWER_A, user: { userId: "u1", fullName: "Site Engineer" },
    materialUsages: usages ?? [{ materialId: CEMENT, quantity: 10 }], ...extra,
  });
const used = async () => ((await readProject(SITE_A)).MaterialUsed ?? []) as any[];

beforeAll(async () => {
  for (const level of ["log", "warn", "error", "info"] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  await startTestDatabase();
});
afterAll(stopTestDatabase);
beforeEach(async () => {
  await clearTestDatabase();
  as(ownerSession);
  await seedProject(SITE_A, {
    batches: [
      { _id: CEMENT, qnt: 100, perUnitCost: 350 },
      { _id: SAND, qnt: 100, perUnitCost: 50 },
    ] as any,
  });
  await col("clients").insertOne({ _id: new Types.ObjectId(COMPANY), name: "Build Co", email: "owner@build.in" });
  for (const [id, first] of [[RAVI, "Ravi"], [SURESH, "Suresh"]]) {
    await col("staffs").insertOne({
      _id: new Types.ObjectId(id), firstName: first, lastName: "K", email: `${first}@build.in`, phoneNumber: "9999999999", role: "site-engineer",
      clients: [{ clientId: COMPANY, clientName: "Build Co" }], assignedProjects: [], permissions: ["contractor"],
    });
  }
  const a = await mkContract(RAVI, [TOWER_A], [{ name: "Plaster", unit: "sqft", rate: 3500, qty: 2000 }, { name: "Slab", unit: "sqft", rate: 18000, qty: 100 }]);
  ravi = a.body.data._id;
  plaster = String(((await col("contractors").findOne({ _id: new Types.ObjectId(ravi) })) as any).workItems[0]._id);
  const b = await mkContract(SURESH, [TOWER_B], [{ name: "Tiles", unit: "sqft", rate: 4500, qty: 400 }]);
  sureshContract = b.body.data._id;
});

describe("GET /api/contractor/works", () => {
  it("lists this section's contracts (and whole-project ones) by work type, with no rate or amount", async () => {
    await mkContract(SURESH, [], [{ name: "Painting", unit: "sqft", rate: 1000, qty: 10 }], "Painting");
    const res = await list(TOWER_A);
    expect(res.status).toBe(200);
    const names = res.body.data.map((w: any) => w.name).sort();
    expect(names).toEqual(["Civil Work", "Painting"]);
    for (const w of res.body.data) expect(Object.keys(w).sort()).toEqual(["contractId", "contractorName", "name"]);
    expect(JSON.stringify(res.body)).not.toMatch(/rate|amount|3500|18000/);
  });

  it("leaves out completed contracts and contracts whose works are all dropped", async () => {
    await col("contractors").updateOne({ _id: new Types.ObjectId(ravi) }, { $set: { "workItems.1.isActive": false } });
    expect((await list(TOWER_A)).body.data.map((w: any) => w.name)).toEqual(["Civil Work"]);
    await col("contractors").updateOne({ _id: new Types.ObjectId(ravi) }, { $set: { "workItems.0.isActive": false } });
    expect((await list(TOWER_A)).body.data).toEqual([]);
    await col("contractors").updateOne({ _id: new Types.ObjectId(ravi) }, { $set: { "workItems.0.isActive": true } });
    await col("contractors").updateOne({ _id: new Types.ObjectId(ravi) }, { $set: { status: "completed" } });
    expect((await list(TOWER_A)).body.data).toEqual([]);
  });

  it("matches a section by either id", async () => {
    await col("contractors").updateOne({ _id: new Types.ObjectId(sureshContract) }, { $set: { sectionIds: [], sectionId: "legacy-sec" } });
    expect((await list("legacy-sec")).body.data.map((w: any) => w.contractId)).toEqual([sureshContract]);
    expect((await list(`nope,legacy-sec`)).body.data.map((w: any) => w.contractId)).toEqual([sureshContract]);
  });

  it("a contractor's login gets only his own works", async () => {
    as(staffSession(SURESH));
    await mkContract(SURESH, [TOWER_A], [{ name: "Tiles A", unit: "sqft", rate: 4500, qty: 40 }]).catch(() => undefined);
    const res = await list(TOWER_A);
    expect(res.body.data.every((w: any) => w.contractorName.startsWith("Suresh"))).toBe(true);
  });

  it("a contract without rates shows its type as the work", async () => {
    await col("contractors").insertOne({
      projectId: new Types.ObjectId(SITE_A), staffId: new Types.ObjectId(RAVI), contractType: "Electrical Works", sectionId: TOWER_A,
      sectionIds: [], workItems: [], totalAmount: 500000, status: "active", payments: [], totalPaid: 0,
    });
    const names = (await list(TOWER_A)).body.data.map((w: any) => w.name);
    expect(names).toContain("Electrical Works");
  });
});

describe("usage with a work", () => {
  const contractWork = () => ({ type: "contract", contractId: ravi, workItemId: plaster });

  it.each([
    ["single route", (w: any) => one({ work: w })],
    ["batch route", (w: any) => many({}, [{ materialId: CEMENT, quantity: 10, work: w }])],
  ])("saves a contract work, with names filled in by the server (%s)", async (_l, run) => {
    expect((await run({ ...contractWork(), name: "forged", contractorName: "forged" })).status).toBe(200);
    const [u] = await used();
    expect(u.work).toMatchObject({ type: "contract", contractId: ravi, workItemId: plaster, name: "Plaster" });
    expect(u.work.contractorName).toMatch(/^Ravi/);
  });

  it("a contractor picked by work type is saved under that type, also when the contract has rates", async () => {
    const res = await one({ work: { type: "contract", contractId: ravi } });
    expect(res.body.workDropped).toBeUndefined();
    const [u] = await used();
    expect(u.work).toMatchObject({ type: "contract", contractId: ravi, name: "Civil Work" });
    expect(u.work.workItemId).toBeUndefined();
  });

  it("saves typed work trimmed to 60 letters, and nothing when none is chosen", async () => {
    await one({ work: { type: "other", name: `  ${"x".repeat(80)}  ` } });
    await one({});
    const [a, b] = await used();
    expect(a.work).toMatchObject({ type: "other", name: "x".repeat(60) });
    expect(b.work).toBeUndefined();
  });

  it("a removed or foreign work is dropped: the usage is still saved, and the user is told", async () => {
    await col("contractors").updateOne({ _id: new Types.ObjectId(ravi) }, { $set: { "workItems.0.isActive": false } });
    const res = await one({ work: contractWork() });
    expect(res.status).toBe(200);
    expect(res.body.workDropped).toBe(true);
    expect((await used())[0].work).toBeUndefined();
    const other = await one({ work: { type: "contract", contractId: new Types.ObjectId().toString(), workItemId: plaster } });
    expect(other.body.workDropped).toBe(true);
  });

  it("is only a label: stock is the same with or without it", async () => {
    await one({ work: contractWork() });
    const p = await readProject(SITE_A);
    expect(p.MaterialAvailable.find((m: any) => String(m._id) === CEMENT).qnt).toBe(90);
    expect(await col("bills").countDocuments({})).toBe(0);
  });

  it("an old app that sends no work saves as before", async () => {
    expect((await one()).status).toBe(200);
    expect((await many()).status).toBe(200);
  });

  it("batch: one work for all, or a different work for each", async () => {
    await many({ work: { type: "other", name: "Plaster " } }, [{ materialId: CEMENT, quantity: 5 }, { materialId: SAND, quantity: 5, work: { type: "other", name: "Tiles" } }]);
    const rows = await used();
    expect(rows.map((r: any) => r.work.name).sort()).toEqual(["Plaster", "Tiles"]);
  });

  it("the activity log keeps the work too", async () => {
    await many({ work: { type: "other", name: "Plaster" } });
    const act = (await col("materialactivities").find({}).toArray()) as any[];
    expect(act[0].materials[0].work).toMatchObject({ type: "other", name: "Plaster" });
  });
});

describe("PATCH material-usage/[usageId]/work", () => {
  const patch = (usageId: string, body: Record<string, unknown>) =>
    call(setWork, "PATCH", `/api/material-usage/${usageId}/work`, { projectId: SITE_A, ...body }, { params: Promise.resolve({ usageId }) });

  it("adds, changes and clears the work later, never the quantity or cost", async () => {
    await one();
    const before = (await used())[0];
    const id = String(before._id);
    expect((await patch(id, { work: { type: "contract", contractId: ravi, workItemId: plaster } })).status).toBe(200);
    expect((await used())[0].work.name).toBe("Plaster");
    expect((await patch(id, { work: { type: "other", name: "Plumbing" } })).status).toBe(200);
    expect((await used())[0].work).toMatchObject({ type: "other", name: "Plumbing" });
    await patch(id, { work: null });
    const after = (await used())[0];
    expect(after.work).toBeUndefined();
    expect([after.qnt, after.totalCost, after.perUnitCost]).toEqual([before.qnt, before.totalCost, before.perUnitCost]);
  });

  it("refuses an unknown usage and a work that isn't on this project", async () => {
    expect((await patch(new Types.ObjectId().toString(), { work: { type: "other", name: "x" } })).status).toBe(404);
    await one();
    const id = String((await used())[0]._id);
    expect((await patch(id, { work: { type: "contract", contractId: new Types.ObjectId().toString(), workItemId: plaster } })).status).toBe(400);
  });
});

describe("what a work really costs", () => {
  it("the contract summary adds the material used for each work, and the material with no work", async () => {
    await one({ qnt: 20, work: { type: "contract", contractId: ravi, workItemId: plaster } }); // 20 × 350 = ₹7,000
    await one({ qnt: 10 }); // no work: ₹3,500
    await one({ qnt: 4, work: { type: "contract", contractId: ravi } }); // the whole contract: ₹1,400
    const res = await call(billsOf, "GET", `/api/contractor/${ravi}/bills`, undefined, { params: Promise.resolve({ id: ravi }) });
    const s = res.body.data.summary;
    expect(s.works.find((w: any) => w.id === plaster).materialCost).toBe(700_000);
    expect(s.materialNoWork).toBe(350_000);
    expect(s.materialContract).toBe(140_000);
  });

  it("the contractor himself does not see the material cost", async () => {
    await one({ qnt: 20, work: { type: "contract", contractId: ravi, workItemId: plaster } });
    await one({ qnt: 4, work: { type: "contract", contractId: ravi } });
    as(staffSession(RAVI));
    const res = await call(billsOf, "GET", `/api/contractor/${ravi}/bills`, undefined, { params: Promise.resolve({ id: ravi }) });
    expect(res.status).toBe(200);
    expect(res.body.data.summary.works.every((w: any) => w.materialCost === 0)).toBe(true);
    expect(res.body.data.summary.materialNoWork).toBe(0);
    expect(res.body.data.summary.materialContract).toBe(0);
  });
});
