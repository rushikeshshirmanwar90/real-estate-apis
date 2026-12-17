/* eslint-disable @typescript-eslint/no-explicit-any -- route answers */
// Step 4 (D4, problems 6 to 8): who may change, pay and see contracts.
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
import { DELETE, GET, PATCH, POST } from "./route";
import { PATCH as setMonthlyPay } from "../users/staff/project-payment/route";
import { POST as createStaff, PUT as updateStaff } from "../users/staff/route";
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import { COMPANY, SITE_A, SITE_B, call, ownerSession, seedProject } from "@/lib/testing/materialHarness";

jest.setTimeout(60_000);

const RAVI = "64b000000000000000000c61"; // a contractor (staff with a contract)
const MEENA = "64b000000000000000000c62"; // site engineer, no special access
const ANIL = "64b000000000000000000c63"; // staff with manageContractors
const SUNIL = "64b000000000000000000c64"; // active partner on Site A
const RAVI_CONTRACT = "64b000000000000000000c71";
const SUNIL_CONTRACT = "64b000000000000000000c72";
const SITE_B_CONTRACT = "64b000000000000000000c73";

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
const as = (session: any) => {
  mockSession.current = session;
};

const contracts = () => mongoose.connection.collection("contractors");
const readContract = (id: string) => contracts().findOne({ _id: new Types.ObjectId(id) });
const pay = (contractorId: string, amount: number, extra: Record<string, unknown> = {}) =>
  call(PATCH, "PATCH", "/api/contractor", { contractorId, action: "add_payment", amount, paymentType: "weekly", ...extra });
const edit = (contractorId: string) =>
  call(PATCH, "PATCH", "/api/contractor", { contractorId, action: "edit_contractor", totalAmount: 999999 });
const remove = (contractorId: string) => call(DELETE, "DELETE", `/api/contractor?contractorId=${contractorId}`);
// Step 16: a contract with payments can't be deleted, so the tests that expect a delete empty it first
// (the refusal is tested in contract-rates.test.ts)
const removeEmptied = async (contractorId: string) => {
  await contracts().updateOne({ _id: new Types.ObjectId(contractorId) }, { $set: { payments: [], totalPaid: 0 } });
  return remove(contractorId);
};
const assign = (staffId: string, projectId = SITE_A) =>
  call(POST, "POST", "/api/contractor", { projectId, staffId, contractType: "Plumbing", totalAmount: 50000 });
const list = (projectId = SITE_A) => call(GET, "GET", `/api/contractor?projectId=${projectId}`);

const staffDoc = (id: string, name: string, permissions: string[] = []) => ({
  _id: new Types.ObjectId(id),
  firstName: name,
  lastName: "K",
  email: `${id}@build.in`,
  phoneNumber: "9999999999",
  role: "site-engineer",
  clients: [{ clientId: COMPANY, clientName: "Build Co" }],
  assignedProjects: [{ projectId: new Types.ObjectId(SITE_A), projectName: "Site A", clientId: new Types.ObjectId(COMPANY), clientName: "Build Co", monthlyPayment: 20000 }],
  permissions,
});
const contractDoc = (id: string, staffId: string, projectId = SITE_A) => ({
  _id: new Types.ObjectId(id),
  projectId: new Types.ObjectId(projectId),
  staffId: new Types.ObjectId(staffId),
  contractType: "Civil Work",
  paymentSchedule: "weekly",
  totalAmount: 100000,
  usedAmount: 40000,
  payments: [{ _id: new Types.ObjectId(), amount: 10000, paymentType: "weekly", paymentDate: new Date(), notes: "" }],
  totalPaid: 10000,
  status: "active",
});

beforeAll(async () => {
  for (const level of ["log", "warn", "error", "info"] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  await startTestDatabase();
});
afterAll(stopTestDatabase);
beforeEach(async () => {
  await clearTestDatabase();
  await seedProject(SITE_A);
  await seedProject(SITE_B);
  await mongoose.connection.collection("clients").insertOne({ _id: new Types.ObjectId(COMPANY), name: "Build Co", email: "owner@build.in" });
  await mongoose.connection.collection("staffs").insertMany([
    staffDoc(RAVI, "Ravi", ["contractor"]),
    staffDoc(MEENA, "Meena", ["addMaterial"]),
    staffDoc(ANIL, "Anil", ["manageContractors"]),
    staffDoc(SUNIL, "Sunil", ["contractor"]),
  ]);
  await contracts().insertMany([
    contractDoc(RAVI_CONTRACT, RAVI),
    contractDoc(SUNIL_CONTRACT, SUNIL),
    contractDoc(SITE_B_CONTRACT, RAVI, SITE_B),
  ]);
  await mongoose.connection.collection("partnerships").insertOne({
    projectId: new Types.ObjectId(SITE_A),
    clientId: new Types.ObjectId(COMPANY),
    name: "Site A partners",
    status: "active",
    partners: [{ partnerId: SUNIL, partnerType: "staff", name: "Sunil", sharePercent: 50, status: "active" }],
  });
});

describe("changing, paying and deleting a contract (problem 6)", () => {
  it.each([
    ["the owner", () => ownerSession],
    ["staff with manageContractors", () => staffSession(ANIL)],
    ["an active partner on the site", () => staffSession(SUNIL)],
  ])("%s may pay, change and delete someone else's contract", async (_label, session) => {
    as(session());
    expect((await pay(RAVI_CONTRACT, 1000)).status).toBe(200);
    expect((await edit(RAVI_CONTRACT)).status).toBe(200);
    expect((await removeEmptied(RAVI_CONTRACT)).status).toBe(200);
  });

  it.each([
    ["a contractor (who has the contractor permission)", RAVI_CONTRACT, () => staffSession(RAVI)],
    ["other staff", RAVI_CONTRACT, () => staffSession(MEENA)],
    ["a partner, for his own contract", SUNIL_CONTRACT, () => staffSession(SUNIL)],
    ["a partner, on a site where he isn't a partner", SITE_B_CONTRACT, () => staffSession(SUNIL)],
  ])("%s gets 403 and nothing changes", async (_label, contract, session) => {
    as(session());
    expect((await pay(contract, 1000)).status).toBe(403);
    expect((await edit(contract)).status).toBe(403);
    expect((await call(PATCH, "PATCH", "/api/contractor", { contractorId: contract, action: "update_status", status: "completed" })).status).toBe(403);
    expect((await remove(contract)).status).toBe(403);
    expect(await readContract(contract)).toMatchObject({ totalPaid: 10000, totalAmount: 100000, status: "active" });
  });

  it("a contractor given manageContractors still can't pay or change his own contract", async () => {
    await mongoose.connection.collection("staffs").updateOne({ _id: new Types.ObjectId(RAVI) }, { $set: { permissions: ["contractor", "manageContractors"] } });
    as(staffSession(RAVI));
    expect((await pay(RAVI_CONTRACT, 1000)).status).toBe(403);
    expect((await edit(RAVI_CONTRACT)).status).toBe(403);
    expect((await pay(SUNIL_CONTRACT, 1000)).status).toBe(200);
  });

  it("assigning a contract follows the same rules", async () => {
    as(staffSession(MEENA));
    expect((await assign(MEENA)).status).toBe(403);
    as(staffSession(RAVI));
    expect((await assign(MEENA)).status).toBe(403);
    as(staffSession(ANIL));
    expect((await assign(ANIL)).status).toBe(403);
    expect((await assign(MEENA)).status).toBe(201);
    as(staffSession(SUNIL));
    expect((await assign(MEENA, SITE_B)).status).toBe(403);
    as(ownerSession);
    expect((await assign(ANIL)).status).toBe(201);
  });
});

describe("paid amounts are checked (problem 8)", () => {
  beforeEach(() => as(ownerSession));

  it("refuses a payment above the balance, and saves nothing", async () => {
    const res = await pay(RAVI_CONTRACT, 90001);
    expect(res.status).toBe(400);
    expect(await readContract(RAVI_CONTRACT)).toMatchObject({ totalPaid: 10000 });
  });

  it("accepts exactly the balance", async () => {
    expect((await pay(RAVI_CONTRACT, 90000)).status).toBe(200);
    expect(await readContract(RAVI_CONTRACT)).toMatchObject({ totalPaid: 100000 });
  });

  it("accepts more than the balance when it is marked as an advance", async () => {
    expect((await pay(RAVI_CONTRACT, 150000, { paymentType: "advance" })).status).toBe(200);
    expect(await readContract(RAVI_CONTRACT)).toMatchObject({ totalPaid: 160000 });
  });

  it("two payments at the same moment can't pass the balance together", async () => {
    const results = await Promise.all([pay(RAVI_CONTRACT, 60000), pay(RAVI_CONTRACT, 60000)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(await readContract(RAVI_CONTRACT)).toMatchObject({ totalPaid: 70000 });
  });
});

describe("GET /api/contractor (D4)", () => {
  const amountsOf = (rows: any[]) => rows.map((r) => ({ id: String(r._id), amount: r.totalAmount ?? null }));

  it("the owner, a partner and staff with manageContractors see every amount", async () => {
    for (const session of [ownerSession, staffSession(SUNIL), staffSession(ANIL)]) {
      as(session);
      const res = await list();
      expect(res.status).toBe(200);
      expect(amountsOf(res.body.data)).toEqual(expect.arrayContaining([
        { id: RAVI_CONTRACT, amount: 100000 },
        { id: SUNIL_CONTRACT, amount: 100000 },
      ]));
    }
  });

  it("a contractor sees only his own contracts, with amounts", async () => {
    as(staffSession(RAVI));
    const res = await list();
    expect(amountsOf(res.body.data)).toEqual([{ id: RAVI_CONTRACT, amount: 100000 }]);
  });

  it("other staff get names and work type only, no amounts", async () => {
    as(staffSession(MEENA));
    const res = await list();
    expect(res.body.data).toHaveLength(2);
    for (const row of res.body.data) {
      expect(row).toMatchObject({ contractType: "Civil Work", status: "active" });
      expect(row.staffId.firstName).toBeDefined();
      for (const field of ["totalAmount", "usedAmount", "totalPaid", "payments", "commitment"]) {
        expect(row[field]).toBeUndefined();
      }
    }
  });

  it("a contractor asking for his own contract by staffId still gets it, as today", async () => {
    as(staffSession(RAVI));
    const res = await call(GET, "GET", `/api/contractor?projectId=${SITE_A}&staffId=${RAVI}`);
    expect(res.body.data).toMatchObject({ _id: RAVI_CONTRACT, totalAmount: 100000 });
  });
});

describe("monthly pay on a project (problem 7)", () => {
  const setPay = () => call(setMonthlyPay, "PATCH", "/api/users/staff/project-payment", { staffId: MEENA, projectId: SITE_A, monthlyPayment: 90000 });

  it.each([
    ["staff", () => staffSession(MEENA)],
    ["staff with manageContractors", () => staffSession(ANIL)],
    ["a partner", () => staffSession(SUNIL)],
  ])("%s gets 403", async (_label, session) => {
    as(session());
    expect((await setPay()).status).toBe(403);
  });

  it("the owner may set it", async () => {
    as(ownerSession);
    expect((await setPay()).status).toBe(200);
  });
});

describe("only the owner or an admin changes permissions or role (item 1)", () => {
  const put = (id: string, body: Record<string, unknown>) =>
    call(updateStaff, "PUT", `/api/users/staff?id=${id}&clientId=${COMPANY}`, body);
  const staffOf = async (id: string) => (await mongoose.connection.collection("staffs").findOne({ _id: new Types.ObjectId(id) })) as any;

  it.each([
    ["give themselves a permission", MEENA, { permissions: ["addMaterial", "placeOrders"] }],
    ["give themselves manageContractors", MEENA, { permissions: ["addMaterial", "manageContractors"] }],
    ["take a permission away from another", ANIL, { permissions: [] }],
    ["change their own role", MEENA, { role: "manager" }],
    ["change another's role", RAVI, { role: "manager" }],
    ["set one entry of the list", MEENA, { "permissions.1": "placeOrders" }],
    ["change project assignments (monthly pay)", MEENA, { assignedProjects: [] }],
    ["change companies", MEENA, { clients: [] }],
  ])("staff can't %s", async (_label, id, body) => {
    const before = await staffOf(id);
    as(staffSession(MEENA));
    expect((await put(id, body)).status).toBe(403);
    const after = await staffOf(id);
    expect(after.permissions).toEqual(before.permissions);
    expect(after.role).toBe(before.role);
    expect(after.assignedProjects).toHaveLength(1);
  });

  it("a partner or staff with manageContractors can't either", async () => {
    for (const me of [SUNIL, ANIL]) {
      as(staffSession(me));
      expect((await put(MEENA, { permissions: ["addMaterial", "placeOrders"] })).status).toBe(403);
    }
  });

  it("normal profile edits still work, also when the same permissions and role are sent back", async () => {
    as(staffSession(MEENA));
    expect((await put(MEENA, { firstName: "Meenakshi", phoneNumber: "9888888888" })).status).toBe(200);
    expect((await put(MEENA, { lastName: "R", permissions: ["addMaterial"], role: "site-engineer" })).status).toBe(200);
    expect(await staffOf(MEENA)).toMatchObject({ firstName: "Meenakshi", lastName: "R", permissions: ["addMaterial"] });
  });

  it("staff can't create a staff member with permissions", async () => {
    as(staffSession(MEENA));
    const res = await call(createStaff, "POST", "/api/users/staff", {
      firstName: "New", lastName: "Hire", email: "new@build.in", phoneNumber: "9000000000", role: "site-engineer",
      clients: [{ clientId: COMPANY, clientName: "Build Co" }], permissions: ["placeOrders"],
    });
    expect(res.status).toBe(403);
  });

  it("the owner can change permissions and role, and give manageContractors", async () => {
    as(ownerSession);
    expect((await put(MEENA, { permissions: ["addMaterial", "manageContractors"], role: "supervisor" })).status).toBe(200);
    expect(await staffOf(MEENA)).toMatchObject({ permissions: ["addMaterial", "manageContractors"], role: "supervisor" });
  });
});

describe("a contract's total can't go below what is paid (item 3)", () => {
  beforeEach(() => as(ownerSession));
  const setTotal = (totalAmount: number) =>
    call(PATCH, "PATCH", "/api/contractor", { contractorId: RAVI_CONTRACT, action: "edit_contractor", totalAmount, contractType: "Civil + Plaster" });

  it("refuses a total below the ₹10,000 paid, and changes nothing", async () => {
    const res = await setTotal(9999);
    expect(res.status).toBe(400);
    expect(await readContract(RAVI_CONTRACT)).toMatchObject({ totalAmount: 100000, contractType: "Civil Work" });
  });

  it("accepts a total equal to what is paid", async () => {
    expect((await setTotal(10000)).status).toBe(200);
    expect(await readContract(RAVI_CONTRACT)).toMatchObject({ totalAmount: 10000, contractType: "Civil + Plaster" });
  });

  it("assigning the same contract again with a lower total is refused too", async () => {
    await contracts().updateOne({ _id: new Types.ObjectId(RAVI_CONTRACT) }, { $set: { contractType: "Plumbing" } });
    const res = await call(POST, "POST", "/api/contractor", { projectId: SITE_A, staffId: RAVI, contractType: "Plumbing", totalAmount: 5000 });
    expect(res.status).toBe(400);
    expect(await readContract(RAVI_CONTRACT)).toMatchObject({ totalAmount: 100000 });
  });

  it("a payment at the same moment is counted", async () => {
    const results = await Promise.all([setTotal(50000), pay(RAVI_CONTRACT, 45000)]);
    const contract: any = await readContract(RAVI_CONTRACT);
    expect(contract.totalAmount).toBeGreaterThanOrEqual(contract.totalPaid);
    expect(results.some((r) => r.status === 200)).toBe(true);
  });
});

describe("GET /api/contractor tells the app what it may do (item 5)", () => {
  const flags = async (session: any) => {
    as(session);
    const rows = (await list()).body.data as any[];
    return Object.fromEntries(rows.map((r) => [String(r._id), { canManage: r.canManage, amountsHidden: r.amountsHidden }]));
  };

  it("owner: may manage every contract", async () => {
    expect(await flags(ownerSession)).toEqual({
      [RAVI_CONTRACT]: { canManage: true, amountsHidden: false },
      [SUNIL_CONTRACT]: { canManage: true, amountsHidden: false },
    });
  });

  it("partner: others' contracts on his site, not his own", async () => {
    expect(await flags(staffSession(SUNIL))).toEqual({
      [RAVI_CONTRACT]: { canManage: true, amountsHidden: false },
      [SUNIL_CONTRACT]: { canManage: false, amountsHidden: false },
    });
  });

  it("contractor: his own, amounts shown, can't manage", async () => {
    expect(await flags(staffSession(RAVI))).toEqual({ [RAVI_CONTRACT]: { canManage: false, amountsHidden: false } });
  });

  it("other staff: amounts hidden, can't manage", async () => {
    expect(await flags(staffSession(MEENA))).toEqual({
      [RAVI_CONTRACT]: { canManage: false, amountsHidden: true },
      [SUNIL_CONTRACT]: { canManage: false, amountsHidden: true },
    });
  });
});

it("deleting a contract closes its open promise (Step 5, problem 11)", async () => {
  as(ownerSession);
  const promises = mongoose.connection.collection("paymentcommitments");
  await promises.insertOne({ entityType: "contractor", entityId: new Types.ObjectId(RAVI_CONTRACT), status: "overdue", amountDue: 90000, totalCost: 100000 });
  expect((await removeEmptied(RAVI_CONTRACT)).status).toBe(200);
  expect(await promises.findOne({})).toMatchObject({ status: "resolved", resolvedReason: "deleted" });
});
