/* eslint-disable @typescript-eslint/no-explicit-any -- route answers */
// Step 16: contracts with a rate for each work, work bills, approval, final settlement.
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
import { DELETE, PATCH, POST } from "./route";
import { PATCH as changeWorks } from "./[id]/work-items/route";
import { GET as listBills, POST as sendBill } from "./[id]/bills/route";
import { PATCH as answerBill } from "./[id]/bills/[billId]/route";
import { POST as settle } from "./[id]/settle/route";
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import { COMPANY, SITE_A, call, ownerSession, seedProject } from "@/lib/testing/materialHarness";

jest.setTimeout(60_000);

const RAVI = "64b000000000000000000c61";
const staffSession = (id: string) => ({
  kind: "user" as const, loginUserId: `${id.slice(0, -2)}99`, email: `${id}@build.in`, userType: "staff",
  userId: id, role: "site-engineer", clientIds: [COMPANY], vendorId: null,
});
const as = (session: any) => {
  mockSession.current = session;
};
const col = (name: string) => mongoose.connection.collection(name);

const WORKS = [
  { name: "Slab", unit: "sqft", rate: 18000, qty: 5000 },
  { name: "Plaster", unit: "sqft", rate: 3500, qty: 12000 },
  { name: "Tiles", unit: "sqft", rate: 4500, qty: 4000 },
];

let contractId = "";
let slab = "";
let plaster = "";
const readContract = async () => (await col("contractors").findOne({ _id: new Types.ObjectId(contractId) })) as any;
const bills = async () => (await col("bills").find({ contractId: new Types.ObjectId(contractId) }).sort({ _id: 1 }).toArray()) as any[];

const create = (extra: Record<string, unknown> = {}) =>
  call(POST, "POST", "/api/contractor", { projectId: SITE_A, staffId: RAVI, contractType: "Civil Work", workItems: WORKS, ...extra });
const send = (items: any[], extra: Record<string, unknown> = {}) =>
  call(sendBill, "POST", `/api/contractor/${contractId}/bills`, { items, ...extra }, { params: Promise.resolve({ id: contractId }) });
const answer = (billId: string, body: Record<string, unknown>) =>
  call(answerBill, "PATCH", `/api/contractor/${contractId}/bills/${billId}`, body, { params: Promise.resolve({ id: contractId, billId }) });
const works = (body: Record<string, unknown>) =>
  call(changeWorks, "PATCH", `/api/contractor/${contractId}/work-items`, body, { params: Promise.resolve({ id: contractId }) });
const settleWith = (body: Record<string, unknown>) =>
  call(settle, "POST", `/api/contractor/${contractId}/settle`, body, { params: Promise.resolve({ id: contractId }) });
const pay = (amount: number, extra: Record<string, unknown> = {}) =>
  call(PATCH, "PATCH", "/api/contractor", { contractorId: contractId, action: "add_payment", amount, paymentType: "weekly", ...extra });
const advance = (amount: number) => pay(amount, { paymentType: "advance" });
const due = async () => {
  const open = (await bills()).filter((b) => b.status === "open");
  return open.reduce((s, b) => s + b.total - b.discount - b.held - b.paid, 0);
};

beforeAll(async () => {
  for (const level of ["log", "warn", "error", "info"] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  await startTestDatabase();
});
afterAll(stopTestDatabase);
beforeEach(async () => {
  await clearTestDatabase();
  as(ownerSession);
  await seedProject(SITE_A);
  await col("clients").insertOne({ _id: new Types.ObjectId(COMPANY), name: "Build Co", email: "owner@build.in" });
  await col("staffs").insertOne({
    _id: new Types.ObjectId(RAVI), firstName: "Ravi", lastName: "K", email: "r@build.in", phoneNumber: "9999999999", role: "site-engineer",
    clients: [{ clientId: COMPANY, clientName: "Build Co" }], assignedProjects: [], permissions: ["contractor"],
  });
  const res = await create({ retentionPercent: 5 });
  expect(res.status).toBe(201);
  contractId = res.body.data._id;
  const c = await readContract();
  slab = String(c.workItems[0]._id);
  plaster = String(c.workItems[1]._id);
});

describe("contract with rates", () => {
  it("the server works out each amount and the total (₹15,00,000), ignoring any amount sent", async () => {
    const c = await readContract();
    expect(c.workItems.map((w: any) => w.amount)).toEqual([90_000_000, 42_000_000, 18_000_000]);
    expect(c.totalAmount).toBe(1_500_000);
    expect(c.retentionPercent).toBe(5);
    const res = await call(POST, "POST", "/api/contractor", {
      projectId: SITE_A, staffId: RAVI, contractType: "Plumbing", workItems: [{ name: "Pipes", unit: "rft", rate: 1000, qty: 10.5, amount: 5 }],
    });
    expect(res.body.data.totalAmount).toBe(105);
  });

  it("assigning the same work again opens it and does not overwrite the amount", async () => {
    const res = await call(POST, "POST", "/api/contractor", { projectId: SITE_A, staffId: RAVI, contractType: "Civil Work", workItems: [{ name: "X", unit: "fixed", amount: 100 }] });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ existing: true, _id: contractId });
    expect((await readContract()).totalAmount).toBe(1_500_000);
  });

  it("an old app sending only a total gets one fixed work; on a contract with rates it is refused", async () => {
    const old = await call(POST, "POST", "/api/contractor", { projectId: SITE_A, staffId: RAVI, contractType: "Painting", totalAmount: 50000 });
    expect(old.status).toBe(201);
    const made: any = await col("contractors").findOne({ _id: new Types.ObjectId(old.body.data._id) });
    expect(made.totalAmount).toBe(50000);
    expect(made.workItems).toHaveLength(1);
    expect(made.workItems[0]).toMatchObject({ name: "Painting", unit: "fixed", amount: 5_000_000 });

    const again = await call(POST, "POST", "/api/contractor", { projectId: SITE_A, staffId: RAVI, contractType: "Civil Work", totalAmount: 1 });
    expect(again.status).toBe(409);
    expect(again.body.message).toMatch(/update the app/i);
    const edit = await call(PATCH, "PATCH", "/api/contractor", { contractorId: contractId, action: "edit_contractor", totalAmount: 5 });
    expect(edit.status).toBe(409);
    // the old app can still edit a contract without rates, and the one work follows
    await call(PATCH, "PATCH", "/api/contractor", { contractorId: String(made._id), action: "edit_contractor", totalAmount: 60000 });
    expect(((await col("contractors").findOne({ _id: made._id })) as any).workItems[0].amount).toBe(6_000_000);
  });

  it("a contract with only a fixed amount still takes payments as before", async () => {
    const old = await call(POST, "POST", "/api/contractor", { projectId: SITE_A, staffId: RAVI, contractType: "Painting", totalAmount: 50000 });
    const paid = await call(PATCH, "PATCH", "/api/contractor", { contractorId: old.body.data._id, action: "add_payment", amount: 50000, paymentType: "final" });
    expect(paid.status).toBe(200);
    expect(((await col("contractors").findOne({ _id: new Types.ObjectId(old.body.data._id) })) as any).status).toBe("completed");
  });

  it("changing a rate needs a reason after the first bill, and old bills keep their rate", async () => {
    const first = await send([{ workItemId: slab, qty: 1500 }, { workItemId: plaster, qty: 2000 }]);
    expect(first.status).toBe(201);
    const billId = first.body.data._id;
    expect((await answer(billId, { action: "approve" })).status).toBe(200);

    expect((await works({ change: [{ workItemId: slab, rate: 19000 }] })).status).toBe(400);
    const changed = await works({ change: [{ workItemId: slab, rate: 19000 }], reason: "Rate revised" });
    expect(changed.status).toBe(200);
    const c = await readContract();
    expect(c.workItems[0].rate).toBe(19000);
    expect(c.workItems[0].rateHistory[0]).toMatchObject({ oldRate: 18000, newRate: 19000, reason: "Rate revised" });
    expect(c.totalAmount).toBe(1_500_000 + 5000 * 10); // slab ₹190 × 5,000 sqft

    expect((await bills())[0].items[0]).toMatchObject({ rate: 18000, amount: 27_000_000 });
    const second = await send([{ workItemId: slab, qty: 100 }]);
    expect(second.body.data.items[0]).toMatchObject({ rate: 19000, amount: 1_900_000 });
  });

  it("adds a work, refuses a duplicate, and a work with bills can't be removed", async () => {
    expect((await works({ add: [{ name: "Staircase", unit: "fixed", amount: 4_000_000 }] })).status).toBe(200);
    expect((await readContract()).totalAmount).toBe(1_500_000 + 40_000);
    expect((await works({ add: [{ name: "slab", unit: "sqft", rate: 1, qty: 1 }] })).status).toBe(409);
    const bill = await send([{ workItemId: slab, qty: 10 }]);
    expect(bill.status).toBe(201);
    expect((await works({ drop: [slab] })).status).toBe(409);
    const stairs = String((await readContract()).workItems[3]._id);
    expect((await works({ drop: [stairs] })).status).toBe(200);
    expect((await readContract()).totalAmount).toBe(1_500_000);
  });
});

describe("work bills", () => {
  it("an advance stays on top of the bills: the bill is due in full, ₹11,60,000 still to be billed", async () => {
    expect((await advance(100000)).status).toBe(200);
    const sent = await send([{ workItemId: slab, qty: 1500 }, { workItemId: plaster, qty: 2000 }]);
    expect(sent.status).toBe(201);
    expect(sent.body.data).toMatchObject({ kind: "work", status: "submitted", total: 34_000_000 });
    expect(await due()).toBe(0); // not a due until approved

    const approved = await answer(sent.body.data._id, { action: "approve" });
    expect(approved.status).toBe(200);
    expect(approved.body.data.bill).toMatchObject({ status: "open", total: 34_000_000, held: 1_700_000 });
    expect(approved.body.data.advanceUsed).toBe(0);
    expect(await due()).toBe(34_000_000 - 1_700_000); // ₹3,23,000

    expect((await pay(150000)).status).toBe(200);
    expect(await due()).toBe(17_300_000); // ₹1,73,000

    const c = await readContract();
    const left = c.workItems.reduce((s: number, w: any) => s + (w.amount - Math.round(w.rate * w.billedQty)), 0);
    expect(left).toBe(116_000_000); // ₹11,60,000

    // the same numbers, from the server, for the contractor screen
    const { summary } = (await call(listBills, "GET", "/x", undefined, { params: Promise.resolve({ id: contractId }) })).body.data;
    expect(summary).toMatchObject({ contract: 150_000_000, approved: 34_000_000, held: 1_700_000, paid: 25_000_000, dueNow: 17_300_000, advance: 10_000_000, advanceGiven: 10_000_000, balance: 125_000_000, toBeBilled: 116_000_000 });
    expect(summary.works[0]).toMatchObject({ name: "Slab", billedQty: 1500, percent: 30 });
    expect(summary.works[1]).toMatchObject({ name: "Plaster", percent: 17 });
  });

  it("the approver can correct the quantity: sent and approved are both kept", async () => {
    const sent = await send([{ workItemId: slab, qty: 1600 }]);
    const res = await answer(sent.body.data._id, { action: "approve", corrections: [{ workItemId: slab, qty: 1500 }] });
    expect(res.status).toBe(200);
    expect(res.body.data.bill.items[0]).toMatchObject({ qty: 1500, sentQty: 1600, amount: 27_000_000, sentAmount: 28_800_000 });
    expect(res.body.data.bill.sentTotal).toBe(28_800_000);
    expect((await readContract()).workItems[0].billedQty).toBe(1500);
  });

  it("a rejected bill gives its sqft back and can't be approved later", async () => {
    const sent = await send([{ workItemId: slab, qty: 1000 }]);
    expect((await readContract()).workItems[0].billedQty).toBe(1000);
    expect((await answer(sent.body.data._id, { action: "reject" })).status).toBe(400); // reason needed
    expect((await answer(sent.body.data._id, { action: "reject", reason: "Measure again" })).status).toBe(200);
    expect((await readContract()).workItems[0].billedQty).toBe(0);
    expect((await answer(sent.body.data._id, { action: "approve" })).status).toBe(409);
    expect(((await bills())[0]).rejectReason).toBe("Measure again");
  });

  it("two bills sent at the same moment can't both use the same sqft", async () => {
    const results = await Promise.all([send([{ workItemId: slab, qty: 3000 }]), send([{ workItemId: slab, qty: 3000 }])]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect((await readContract()).workItems[0].billedQty).toBe(3000);
    expect((await bills()).filter((b) => b.status === "submitted")).toHaveLength(1);
  });

  it("more than the plan: refused, then allowed with the owner's reason, which raises the plan and the contract total", async () => {
    const refused = await send([{ workItemId: slab, qty: 5200 }]);
    expect(refused.status).toBe(409);
    expect(refused.body.message).toMatch(/5,000 sqft is left/);
    expect((await send([{ workItemId: slab, qty: 5200 }], { confirmOverPlan: true })).status).toBe(400); // reason needed
    const ok = await send([{ workItemId: slab, qty: 5200 }], { confirmOverPlan: true, overPlanReason: "Extra area, 2nd floor" });
    expect(ok.status).toBe(201);
    const c = await readContract();
    expect(c.workItems[0]).toMatchObject({ qty: 5200, billedQty: 5200, amount: 93_600_000 });
    expect(c.workItems[0].rateHistory.at(-1)).toMatchObject({ oldQty: 5000, newQty: 5200, reason: "Extra area, 2nd floor" });
    expect(c.totalAmount).toBe(1_500_000 + 36_000);
  });

  it("a bill needs at least one work, and a fixed work needs an amount", async () => {
    expect((await send([])).status).toBe(400);
    await works({ add: [{ name: "Staircase", unit: "fixed", amount: 4_000_000 }] });
    const stairs = String((await readContract()).workItems[3]._id);
    expect((await send([{ workItemId: stairs }])).status).toBe(400);
    expect((await send([{ workItemId: stairs, amount: 5_000_000 }])).status).toBe(409);
    const ok = await send([{ workItemId: stairs, amount: 1_000_000 }]);
    expect(ok.status).toBe(201);
    expect((await readContract()).workItems[3].billedQty).toBe(1_000_000);
  });

  it("the same requestId sends one bill", async () => {
    const a = await send([{ workItemId: slab, qty: 100 }], { requestId: "r-1" });
    const b = await send([{ workItemId: slab, qty: 100 }], { requestId: "r-1" });
    expect([a.status, b.status]).toEqual([201, 201]);
    expect((await bills()).filter((x) => x.status === "submitted")).toHaveLength(1);
    expect((await readContract()).workItems[0].billedQty).toBe(100);
  });
});

describe("who can do what", () => {
  it("the contractor sends his own bill, sees it, but can't approve it or change rates; he can't go above the plan", async () => {
    as(staffSession(RAVI));
    const sent = await send([{ workItemId: slab, qty: 100 }]);
    expect(sent.status).toBe(201);
    expect((await call(listBills, "GET", "/x", undefined, { params: Promise.resolve({ id: contractId }) })).body.data.bills).toHaveLength(1);
    expect((await answer(sent.body.data._id, { action: "approve" })).status).toBe(403);
    expect((await works({ change: [{ workItemId: slab, rate: 99999 }] })).status).toBe(403);
    const over = await send([{ workItemId: slab, qty: 9000 }], { confirmOverPlan: true, overPlanReason: "I need more" });
    expect(over.status).toBe(403);
    expect((await readContract()).workItems[0].billedQty).toBe(100);
  });

  it("another staff member can't send, approve or see a contract's bills", async () => {
    await col("staffs").insertOne({ _id: new Types.ObjectId("64b000000000000000000c62"), firstName: "Meena", lastName: "K", clients: [], assignedProjects: [], permissions: [] });
    as(staffSession("64b000000000000000000c62"));
    expect((await send([{ workItemId: slab, qty: 1 }])).status).toBe(403);
    expect((await call(listBills, "GET", "/x", undefined, { params: Promise.resolve({ id: contractId }) })).status).toBe(403);
  });
});

describe("closing", () => {
  it("a final payment no longer completes a contract with rates", async () => {
    const res = await pay(1000, { paymentType: "final" });
    expect(res.status).toBe(200);
    expect((await readContract()).status).toBe("active");
    expect((await call(PATCH, "PATCH", "/api/contractor", { contractorId: contractId, action: "update_status", status: "completed" })).status).toBe(409);
  });

  it("can't be deleted once it has a bill; one with nothing can", async () => {
    await send([{ workItemId: slab, qty: 10 }]);
    const refused = await call(DELETE, "DELETE", `/api/contractor?contractorId=${contractId}`);
    expect(refused.status).toBe(409);
    expect(await readContract()).not.toBeNull();
    const fresh = await call(POST, "POST", "/api/contractor", { projectId: SITE_A, staffId: RAVI, contractType: "Painting", workItems: [{ name: "Walls", unit: "sqft", rate: 100, qty: 10 }] });
    expect((await call(DELETE, "DELETE", `/api/contractor?contractorId=${fresh.body.data._id}`)).status).toBe(200);
  });

  it("final settlement: security money given back, balance paid, unbilled sqft closed, then completed", async () => {
    const sent = await send([{ workItemId: slab, qty: 1500 }]);
    await answer(sent.body.data._id, { action: "approve" }); // ₹2,70,000, ₹13,500 held
    expect(await due()).toBe(25_650_000);

    // a bill waiting for approval blocks it
    const waiting = await send([{ workItemId: plaster, qty: 100 }]);
    expect((await settleWith({ action: "complete" })).status).toBe(409);
    await answer(waiting.body.data._id, { action: "reject", reason: "No" });

    // security money still held
    expect((await settleWith({ action: "complete" })).body.message).toMatch(/security money/);
    const released = await settleWith({ action: "release" });
    expect(released.body.data).toMatchObject({ released: 1_350_000, due: 27_000_000 });

    // still due: pay it or close it with a reason
    const stillDue = await settleWith({ action: "complete" });
    expect(stillDue.status).toBe(409);
    expect(stillDue.body.message).toMatch(/still due/);
    expect((await pay(270000, { paymentType: "weekly" })).status).toBe(200);
    expect(await due()).toBe(0);

    const done = await settleWith({ action: "complete" });
    expect(done.status).toBe(200);
    const c = await readContract();
    expect(c.status).toBe("completed");
    expect(c.workItems[0]).toMatchObject({ qty: 1500, amount: 27_000_000, closedQty: 3500 });
    expect(c.totalAmount).toBe(270000);
    expect(c.settlement.closedWorks).toBe(3);
  });

  it("a balance can be closed with a reason (a discount on the bill); the money is not lost", async () => {
    const sent = await send([{ workItemId: slab, qty: 100 }]);
    await answer(sent.body.data._id, { action: "approve" }); // ₹18,000, ₹900 held
    await settleWith({ action: "release" });
    expect(await due()).toBe(1_800_000);
    const done = await settleWith({ action: "complete", closeReason: "Settled in cash talk" });
    expect(done.status).toBe(200);
    expect(done.body.data.writtenOff).toBe(1_800_000);
    const [bill] = await bills();
    expect(bill).toMatchObject({ discount: 1_800_000, paid: 0, status: "paid" });
    expect(bill.discountReason).toMatch(/Settled in cash talk/);
  });
});

describe("a work bill entered as an amount", () => {
  it("keeps the amount typed and works out the quantity from the rate", async () => {
    const res = await send([{ workItemId: slab, amount: 100_000 }]); // ₹1,000 at ₹180 = 5.56 sqft
    expect(res.status).toBe(201);
    const [b] = await bills();
    expect(b.items[0]).toMatchObject({ qty: 5.56, amount: 100_000, sentAmount: 100_000 });
    expect(b.total).toBe(100_000);
    const list = await call(listBills, "GET", `/api/contractor/${contractId}/bills`, undefined, { params: Promise.resolve({ id: contractId }) });
    const w = list.body.data.summary.works.find((x: any) => x.id === slab);
    expect([w.billedQty, w.billedAmount]).toEqual([5.56, 100_000]);
    expect(list.body.data.summary.toBeBilled).toBe(150_000_000 - 100_000);
  });

  it("the approver corrects the amount; both numbers are kept", async () => {
    await send([{ workItemId: slab, amount: 27_000_000 }]);
    const [b] = await bills();
    const res = await answer(String(b._id), { action: "approve", corrections: [{ workItemId: slab, amount: 25_200_000 }] });
    expect(res.status).toBe(200);
    const [after] = await bills();
    expect(after.items[0]).toMatchObject({ qty: 1400, amount: 25_200_000, sentQty: 1500, sentAmount: 27_000_000 });
    expect((await readContract()).workItems[0].billedQty).toBe(1400);
  });

  it("refuses more than the plan has left", async () => {
    const res = await send([{ workItemId: slab, amount: 90_100_000 }]); // the work is ₹9,00,000
    expect(res.status).toBe(409);
    expect(await bills()).toEqual([]);
  });
});

