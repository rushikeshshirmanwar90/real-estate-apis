/* eslint-disable @typescript-eslint/no-explicit-any -- route answers */
// Adding a contractor with an advance: who can be added, and how the advance counts.
jest.mock("@/lib/db", () => ({ __esModule: true, default: jest.fn(async () => undefined) }));
jest.mock("@/lib/utils/redis-helpers", () => jest.requireActual("@/lib/testing/materialHarness").fakeRedisHelpers);
jest.mock("@/lib/services/pushNotificationService", () => ({
  PushNotificationService: { sendToUsers: jest.fn(async () => undefined), sendToClientAdmins: jest.fn(async () => undefined) },
}));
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
}));

import mongoose, { Types } from "mongoose";
import { DELETE, PATCH, POST } from "./route";
import { PATCH as changeWorks } from "./[id]/work-items/route";
import { GET as listBills, POST as sendBill } from "./[id]/bills/route";
import { PATCH as answerBill } from "./[id]/bills/[billId]/route";
import { POST as settle } from "./[id]/settle/route";
import { POST as reverse } from "../payments/[id]/reverse/route";
import { findBillMismatches } from "@/lib/services/money/check";
import { PushNotificationService } from "@/lib/services/pushNotificationService";
import { MoneyRequest } from "@/lib/models/Xsite/MoneyRequest";
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import { COMPANY, SITE_A, call, ownerSession, seedProject } from "@/lib/testing/materialHarness";

jest.setTimeout(60_000);

const RAVI = "64b000000000000000000c61"; // on the team
const ASHA = "64b000000000000000000c62"; // registered, not on the team
const ANIL = "64b000000000000000000c63"; // staff with manageContractors
const OTHER = "64b000000000000000000a02";
const LAKH = 10_000_000; // ₹1,00,000 in paise

const col = (name: string) => mongoose.connection.collection(name);
const as = (session: any) => (mockSession.current = session);
const staffSession = (id: string) => ({ ...ownerSession, userType: "staff", userId: id, role: "site-engineer" });
const staffDoc = (id: string, firstName: string, clientId: string, permissions: string[] = []) => ({
  _id: new Types.ObjectId(id), firstName, lastName: "K", email: `${firstName}@x.in`, phoneNumber: "9999999999", role: "supervisor",
  clients: [{ clientId, clientName: "Co" }], assignedProjects: [], permissions,
});
const person = async (id: string) => (await col("staffs").findOne({ _id: new Types.ObjectId(id) })) as any;

let id = "";
const ctx = (extra: Record<string, string> = {}) => ({ params: Promise.resolve({ id, ...extra }) });
/** A ₹5,00,000 contract with one fixed work */
const add = async (body: Record<string, unknown> = {}) => {
  const res = await call(POST, "POST", "/api/contractor", {
    projectId: SITE_A, staffId: RAVI, contractType: "Civil Work", workItems: [{ name: "Civil Work", unit: "fixed", amount: 5 * LAKH }], ...body,
  });
  if (res.status === 201) id = res.body.data._id;
  return res;
};
const contract = async () => (await col("contractors").findOne({ _id: new Types.ObjectId(id) })) as any;
const summary = async () => (await call(listBills, "GET", "/x", undefined, ctx())).body.data.summary;
/** A bill for `amount` paise, approved */
const bill = async (amount: number) => {
  const c = await contract();
  const sent = await call(sendBill, "POST", "/x", { items: [{ workItemId: String(c.workItems[0]._id), amount }] }, ctx());
  expect(sent.status).toBe(201);
  const res = await call(answerBill, "PATCH", "/x", { action: "approve" }, ctx({ billId: sent.body.data._id }));
  expect(res.status).toBe(200);
  return res.body.data;
};
const pay = (rupees: number, paymentType = "weekly") =>
  call(PATCH, "PATCH", "/api/contractor", { contractorId: id, action: "add_payment", amount: rupees, paymentType });
const settleWith = (body: Record<string, unknown>) => call(settle, "POST", "/x", body, ctx());

beforeAll(async () => {
  for (const level of ["log", "warn", "error", "info"] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  await startTestDatabase();
  await MoneyRequest.syncIndexes();
});
afterAll(stopTestDatabase);
beforeEach(async () => {
  await clearTestDatabase();
  jest.mocked(PushNotificationService.sendToUsers).mockClear();
  as(ownerSession);
  await seedProject(SITE_A);
  await col("clients").insertOne({ _id: new Types.ObjectId(COMPANY), name: "Build Co", email: "owner@build.in", staffs: [RAVI] });
  await col("staffs").insertMany([staffDoc(RAVI, "Ravi", COMPANY), staffDoc(ASHA, "Asha", OTHER), staffDoc(ANIL, "Anil", COMPANY, ["manageContractors"])]);
});
// Every bill agrees with its payments after each test
afterEach(async () => expect(await findBillMismatches()).toEqual([]));

describe("who can be added", () => {
  it("a registered person who is not on the team joins it with the contract, keeps the other company, and is told", async () => {
    await col("staffrequests").insertOne({ clientId: new Types.ObjectId(COMPANY), staffId: new Types.ObjectId(ASHA), status: "pending", requestedBy: new Types.ObjectId() });
    const res = await add({ staffId: ASHA });
    expect(res.status).toBe(201);
    expect(res.body.data.addedToTeam).toBe(true);

    const asha = await person(ASHA);
    expect(asha.clients.map((c: any) => [c.clientId, c.isContractor ?? false])).toEqual([[OTHER, false], [COMPANY, true]]);
    expect(asha.permissions).toContain("contractor");
    expect(asha.assignedProjects.map((p: any) => String(p.projectId))).toEqual([SITE_A]);
    expect((await col("clients").findOne({ _id: new Types.ObjectId(COMPANY) }) as any).staffs).toContain(ASHA);
    expect((await col("staffrequests").findOne({}) as any).status).toBe("accepted");
    expect(PushNotificationService.sendToUsers).toHaveBeenCalledWith([ASHA], "New contract", expect.stringMatching(/Build Co.*You are now on their team/), expect.anything(), expect.anything());
  });

  it("someone already on the team is not added twice", async () => {
    expect((await add()).body.data.addedToTeam).toBe(false);
    expect((await person(RAVI)).clients).toHaveLength(1);
  });

  it("staff who manage contractors add team members only", async () => {
    as(staffSession(ANIL));
    expect((await add({ staffId: ASHA })).status).toBe(403);
    expect((await person(ASHA)).clients).toHaveLength(1);
    expect((await add()).status).toBe(201);
  });

  it("a refused contract adds nobody to the team", async () => {
    for (const wrong of [{ workItems: [{ name: "Slab", unit: "sqft", rate: 100, qty: 0 }] }, { advance: { amount: 6 * LAKH } }, { advance: { amount: LAKH, paymentDate: "someday" } }]) {
      expect((await add({ staffId: ASHA, ...wrong })).status).toBe(400);
    }
    expect((await person(ASHA)).clients).toHaveLength(1);
    expect(await col("contractors").countDocuments()).toBe(0);
  });
});

describe("the advance", () => {
  it("is saved with the contract, as one payment", async () => {
    const res = await add({ advance: { amount: LAKH / 2, paymentDate: "2026-12-01", notes: "Cash" } });
    expect(res.status).toBe(201);
    const c = await contract();
    expect(c).toMatchObject({ totalPaid: 50000, status: "active" });
    expect(c.payments).toEqual([expect.objectContaining({ amount: 50000, paymentType: "advance", notes: "Cash", paymentDate: new Date("2026-12-01") })]);
    expect(await col("payeepayments").countDocuments()).toBe(1);
    expect(await summary()).toMatchObject({ contract: 5 * LAKH, paid: LAKH / 2, advanceGiven: LAKH / 2, advance: LAKH / 2, dueNow: 0, balance: 4.5 * LAKH });
  });

  it("₹50,000 advance and a ₹40,000 bill: the bill is due in full, and ₹90,000 is given in all", async () => {
    await add({ advance: { amount: 5_000_000 } });
    expect((await bill(4_000_000)).advanceUsed).toBe(0);
    expect(await summary()).toMatchObject({ dueNow: 4_000_000, paid: 5_000_000, advance: 5_000_000 });
    expect((await pay(40000)).status).toBe(200);
    expect(await summary()).toMatchObject({ dueNow: 0, paid: 9_000_000, advanceGiven: 5_000_000, advance: 5_000_000, balance: 5 * LAKH - 9_000_000 });
  });

  it("is used at the end, so the total given never passes the contract", async () => {
    await add({ advance: { amount: LAKH } });
    await bill(3 * LAKH);
    expect((await pay(300000)).status).toBe(200);
    // ₹1,00,000 is left to give, so the advance pays half of the last ₹2,00,000
    expect((await bill(2 * LAKH)).advanceUsed).toBe(LAKH);
    expect(await summary()).toMatchObject({ dueNow: LAKH, balance: LAKH, advance: 0 });
    expect((await pay(100000)).status).toBe(200);
    expect(await summary()).toMatchObject({ dueNow: 0, balance: 0, paid: 5 * LAKH });
    expect((await settleWith({ action: "complete" })).status).toBe(200);
  });

  it("given while a bill is due, it doesn't pay that bill; given at the end, it does", async () => {
    await add();
    await bill(4 * LAKH);
    expect((await pay(50000, "advance")).status).toBe(200);
    expect((await summary()).dueNow).toBe(4 * LAKH);
    expect((await pay(100000, "advance")).status).toBe(200);
    // ₹3,50,000 is left to give, so no more than that is due
    expect(await summary()).toMatchObject({ dueNow: 3.5 * LAKH, balance: 3.5 * LAKH, advance: LAKH });
  });

  it("money paid ahead that is not an advance still goes against the next bill", async () => {
    await add();
    await pay(10000, "weekly");
    expect((await bill(4_000_000)).advanceUsed).toBe(1_000_000);
    expect((await summary()).dueNow).toBe(3_000_000);
  });

  it("work that stops early: final settlement uses the advance on what is due", async () => {
    await add({ advance: { amount: 5_000_000 } });
    await bill(4 * LAKH);
    const released = await settleWith({ action: "release" });
    expect(released.body.data).toMatchObject({ released: 0, advanceUsed: 5_000_000, due: 3.5 * LAKH });
    expect((await pay(350000)).status).toBe(200);
    expect((await settleWith({ action: "complete" })).status).toBe(200);
    expect(await contract()).toMatchObject({ status: "completed", totalAmount: 400000, totalPaid: 400000 });
  });

  it("security money and the advance together never pass the contract", async () => {
    await add({ retentionPercent: 5, advance: { amount: 5_000_000 } });
    await bill(5 * LAKH); // ₹25,000 held, ₹4,50,000 left to give
    expect(await summary()).toMatchObject({ dueNow: 4.5 * LAKH, held: 2_500_000, balance: 4.5 * LAKH });
    expect((await pay(450000)).status).toBe(200);
    expect((await settleWith({ action: "release" })).body.data).toMatchObject({ released: 2_500_000, due: 0 });
    expect((await settleWith({ action: "complete" })).status).toBe(200);
  });

  it("a smaller contract uses the advance for what no longer fits", async () => {
    await add({ advance: { amount: LAKH } });
    await bill(3 * LAKH);
    const work = String((await contract()).workItems[0]._id);
    expect((await call(changeWorks, "PATCH", "/x", { change: [{ workItemId: work, amount: 3.5 * LAKH }], reason: "Less work" }, ctx())).status).toBe(200);
    expect(await summary()).toMatchObject({ dueNow: 2.5 * LAKH, balance: 2.5 * LAKH });
  });

  it("the same request twice gives one contract and one advance", async () => {
    const body = { requestId: "contract-1", advance: { amount: 5_000_000 } };
    const first = await add(body);
    const again = await add(body);
    expect(again.body.data._id).toBe(first.body.data._id);
    expect(await col("contractors").countDocuments()).toBe(1);
    expect(await col("payeepayments").countDocuments()).toBe(1);
  });

  it("is never lost when the person already has this work: the request is refused", async () => {
    await add();
    const again = await add({ advance: { amount: 5_000_000 } });
    expect(again.status).toBe(409);
    expect((await contract()).payments).toEqual([]);
  });

  it("on a site with partners, the partner account gets it once", async () => {
    await col("partnerships").insertOne({ projectId: new Types.ObjectId(SITE_A), clientId: new Types.ObjectId(COMPANY), name: "P", status: "active", partners: [] });
    await add({ advance: { amount: 5_000_000 }, paidBy: { type: "pool" } });
    const lines = await col("partnershiptransactions").find({}).toArray();
    expect(lines.map((l) => [l.amount, l.category])).toEqual([[50000, "contractor"]]);
  });

  it("a wrong advance can be reversed: it comes off the contract and the partner account, and the contract can go", async () => {
    await col("partnerships").insertOne({ projectId: new Types.ObjectId(SITE_A), clientId: new Types.ObjectId(COMPANY), name: "P", status: "active", partners: [] });
    await add({ advance: { amount: LAKH }, paidBy: { type: "pool" } });
    const payment = (await col("payeepayments").findOne({})) as any;
    const res = await call(reverse, "POST", "/x", { reason: "Typed wrong" }, { params: Promise.resolve({ id: String(payment._id) }) });
    expect(res.status).toBe(200);
    expect(await contract()).toMatchObject({ payments: [], totalPaid: 0 });
    expect(await summary()).toMatchObject({ paid: 0, advanceGiven: 0, balance: 5 * LAKH });
    expect((await col("partnershiptransactions").findOne({}) as any).status).toBe("void");
    expect((await call(DELETE, "DELETE", `/api/contractor?contractorId=${id}`)).status).toBe(200);
  });
});
