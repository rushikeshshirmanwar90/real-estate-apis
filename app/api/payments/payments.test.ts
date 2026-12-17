/* eslint-disable @typescript-eslint/no-explicit-any -- route answers */
// Step 12: the payments, payees and bills APIs, and who may use each one.
jest.mock("@/lib/db", () => ({ __esModule: true, default: jest.fn(async () => undefined) }));
jest.mock("@/lib/utils/redis-helpers", () => jest.requireActual("@/lib/testing/materialHarness").fakeRedisHelpers);
const mockSession = { current: null as any };
jest.mock("@/lib/auth", () => ({
  ...jest.requireActual("@/lib/auth"),
  checkValidClient: jest.fn(async () => mockSession.current),
}));

import mongoose, { Types } from "mongoose";
import { GET as overviewGET } from "./overview/route";
import { GET as paymentsGET, POST as paymentsPOST } from "./route";
import { POST as reversePOST } from "./[id]/reverse/route";
import { GET as paymentGET } from "./[id]/route";
import { GET as otherCostsGET } from "./other-costs/route";
import { GET as payeesGET } from "../payees/route";
import { GET as payeeGET, PATCH as payeePATCH } from "../payees/[id]/route";
import { POST as discountPOST } from "../bills/[id]/discount/route";
import { createBill, recordPayment, type MoneyActor } from "@/lib/services/money";
import { Bill } from "@/lib/models/Xsite/Bill";
import { Payee } from "@/lib/models/Xsite/Payee";
import { PayeePayment } from "@/lib/models/Xsite/PayeePayment";
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import { COMPANY, SITE_A, SITE_B, call, ownerSession, seedProject } from "@/lib/testing/materialHarness";

jest.setTimeout(60_000);

const MEENA = "64b000000000000000000c62"; // site engineer: no money
const RAVI = "64b000000000000000000c61"; // contractor with a contract on Site A
const SUNIL = "64b000000000000000000c64"; // active partner on Site A only
const KIRAN = "64b000000000000000000c65"; // manageContractors
const VENDOR_LOGIN = "64b000000000000000000c70";
const OTHER_COMPANY = "64b000000000000000000a02";
const staffSession = (id: string, extra: Record<string, unknown> = {}) => ({
  kind: "user" as const, loginUserId: `${id.slice(0, -2)}99`, email: `${id}@build.in`, userType: "staff", userId: id, role: "site-engineer",
  clientIds: [COMPANY], vendorId: null, ...extra,
});
const shopSession = { kind: "user" as const, loginUserId: VENDOR_LOGIN, email: "shop@x.in", userType: "vendor", userId: VENDOR_LOGIN, role: null, clientIds: [], vendorId: "64b000000000000000000f02" };
const as = (s: any) => {
  mockSession.current = s;
};
const admin: MoneyActor = { id: ownerSession.userId, role: "admin" };
const POOL = { type: "pool" as const };
const oid = (s: string) => new Types.ObjectId(s);
const q = (extra = "") => `?clientId=${COMPANY}${extra}`;
const ctx = (id: unknown) => ({ params: Promise.resolve({ id: String(id) }) });

let shree: any, patil: any, ramesh: any;
let shreeA: any, shreeB: any, patilA: any, workA: any;
let firstPayment: any;

beforeAll(async () => {
  for (const level of ["log", "warn", "error", "info"] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  await startTestDatabase();
  await Promise.all([Bill, Payee, PayeePayment].map((m) => m.syncIndexes()));
});
afterAll(stopTestDatabase);

beforeEach(async () => {
  await clearTestDatabase();
  as(ownerSession);
  await seedProject(SITE_A);
  await seedProject(SITE_B);
  const staffs = mongoose.connection.collection("staffs");
  await staffs.insertMany([
    { _id: oid(RAVI), firstName: "Ramesh", lastName: "K", permissions: [] },
    { _id: oid(MEENA), firstName: "Meena", lastName: "S", permissions: [] },
    { _id: oid(SUNIL), firstName: "Sunil", lastName: "P", permissions: [] },
    { _id: oid(KIRAN), firstName: "Kiran", lastName: "M", permissions: ["manageContractors"] },
  ]);
  await mongoose.connection.collection("contractors").insertOne({
    _id: new Types.ObjectId(), projectId: oid(SITE_A), staffId: oid(RAVI), contractType: "Electrical", totalAmount: 100000, status: "active",
  });
  await mongoose.connection.collection("partnerships").insertOne({
    projectId: oid(SITE_A), clientId: oid(COMPANY), name: "A", status: "active",
    partners: [{ partnerId: SUNIL, partnerType: "staff", name: "Sunil", sharePercent: 50, status: "active" }],
  });

  const make = (name: string, type: "vendor" | "contractor", extra = {}) => Payee.create({ clientId: oid(COMPANY), type, name, ...extra });
  shree = await make("Shree Traders", "vendor");
  patil = await make("Patil Cement", "vendor");
  ramesh = await make("Ramesh K", "contractor", { staffId: oid(RAVI) });
  const bill = async (payee: any, projectId: string, total: number, kind: any = "material", extra: any = {}) =>
    (await createBill({ clientId: COMPANY, projectId, payeeId: payee._id, kind, total, billDate: new Date("2026-12-01"), actor: admin, ...extra })).bill;
  shreeA = await bill(shree, SITE_A, 10_000_000);
  shreeB = await bill(shree, SITE_B, 5_000_000);
  patilA = await bill(patil, SITE_A, 3_000_000);
  workA = await bill(ramesh, SITE_A, 8_000_000, "work", { status: "open" });
  await bill(ramesh, SITE_A, 2_000_000, "work"); // waits for approval: never counted as due
  // a pay-by date that has passed, for Shree's Site A bill
  await mongoose.connection.collection("paymentcommitments").insertOne({
    clientId: oid(COMPANY), projectId: oid(SITE_A), billId: shreeA._id, entityType: "material", entityId: new Types.ObjectId(),
    entityLabel: "Cement", vendorName: "Shree Traders", amountDue: 100000, totalCost: 100000, commitmentDate: new Date("2020-01-01"), status: "overdue",
  });
  firstPayment = (await recordPayment({
    clientId: COMPANY, payeeId: shree._id, amount: 1_000_000, method: "upi", date: new Date(), allocations: [{ billId: shreeA._id }], actor: admin, paidBy: POOL,
  })).payment;
  await recordPayment({
    clientId: COMPANY, payeeId: patil._id, amount: 500_000, method: "cash", date: new Date("2026-01-05"), allocations: [{ billId: patilA._id }], actor: admin, paidBy: POOL,
  });
});

const sumDue = (rows: any[]) => rows.reduce((s, r) => s + r.balance.due, 0);
const pay = (body: Record<string, unknown>) => call(paymentsPOST, "POST", "/api/payments", { clientId: COMPANY, method: "upi", paidBy: POOL, ...body });

describe("who can use these routes (section 4)", () => {
  const sessions: Array<[string, any, number]> = [
    ["a site engineer", staffSession(MEENA), 403],
    ["a shop", shopSession, 403],
  ];
  const everyRead = () => [
    () => call(overviewGET, "GET", `/api/payments/overview${q()}`),
    () => call(paymentsGET, "GET", `/api/payments${q()}`),
    () => call(otherCostsGET, "GET", `/api/payments/other-costs${q()}`),
    () => call(payeesGET, "GET", `/api/payees${q()}`),
    () => call(payeeGET, "GET", `/api/payees/${shree._id}${q()}`, undefined, ctx(shree._id)),
  ];

  it.each(sessions)("%s: every payment route is refused", async (_n, session, status) => {
    as(session);
    for (const run of everyRead()) expect((await run()).status).toBe(status);
    expect((await pay({ payeeId: String(shree._id), amount: 100, allocations: [{ billId: String(shreeA._id) }] })).status).toBe(status);
    expect((await call(reversePOST, "POST", "/x", { clientId: COMPANY, reason: "x" }, ctx(firstPayment._id))).status).toBe(status);
    expect((await call(payeePATCH, "PATCH", "/x", { clientId: COMPANY, name: "X" }, ctx(shree._id))).status).toBe(status);
    expect((await call(discountPOST, "POST", "/x", { clientId: COMPANY, amount: 100, reason: "x" }, ctx(shreeA._id))).status).toBe(status);
  });

  it("another company's data is refused", async () => {
    expect((await call(payeesGET, "GET", `/api/payees?clientId=${OTHER_COMPANY}`)).status).toBe(403);
    expect((await call(paymentsGET, "GET", `/api/payments?clientId=${OTHER_COMPANY}`)).status).toBe(403);
  });

  it("a contractor sees only his own account and cannot pay, reverse, edit or discount", async () => {
    as(staffSession(RAVI));
    expect((await call(overviewGET, "GET", `/api/payments/overview${q()}`)).status).toBe(403);
    const list = await call(payeesGET, "GET", `/api/payees${q()}`);
    expect(list.body.data.items.map((p: any) => p.name)).toEqual(["Ramesh K"]);
    expect((await call(payeeGET, "GET", "/x", undefined, ctx(ramesh._id))).status).toBe(200);
    expect((await call(payeeGET, "GET", `/api/payees/${shree._id}${q()}`, undefined, ctx(shree._id))).status).toBe(404);
    const pays = await call(paymentsGET, "GET", `/api/payments${q()}`);
    expect(pays.body.data.items.every((p: any) => p.payee.id === String(ramesh._id))).toBe(true);
    expect((await pay({ payeeId: String(ramesh._id), amount: 100, allocations: [{ billId: String(workA._id) }] })).status).toBe(403);
    expect((await call(discountPOST, "POST", "/x", { clientId: COMPANY, amount: 100, reason: "x" }, ctx(workA._id))).status).toBe(403);
  });

  it("a partner sees, and pays, only their own site", async () => {
    as(staffSession(SUNIL));
    const overview = await call(overviewGET, "GET", `/api/payments/overview${q()}`);
    expect(overview.body.data.owe).toBe(9_000_000 + 2_500_000 + 8_000_000); // Site A only: Shree 90,000 + Patil 25,000 + Ramesh 80,000
    const list = await call(payeesGET, "GET", `/api/payees${q()}`);
    const shreeRow = list.body.data.items.find((p: any) => p.name === "Shree Traders");
    expect(shreeRow.balance.due).toBe(9_000_000); // not Site B's 50,000
    const account = await call(payeeGET, "GET", `/api/payees/${shree._id}${q()}`, undefined, ctx(shree._id));
    expect(account.body.data.bills.items.map((b: any) => b.projectId)).toEqual([SITE_A]);
    // pay on Site A: only after saying who paid, since Site A has a partnership
    const ok = await pay({ payeeId: String(patil._id), amount: 100_000, allocations: [{ billId: String(patilA._id) }], paidBy: { type: "partner", partnerId: SUNIL } });
    expect(ok.status).toBe(200);
    expect((await pay({ payeeId: String(shree._id), amount: 100_000, allocations: [{ billId: String(shreeB._id) }] })).status).toBe(403);
    expect((await call(reversePOST, "POST", "/x", { clientId: COMPANY, reason: "x" }, ctx(firstPayment._id))).status).toBe(403);
    expect((await call(payeePATCH, "PATCH", "/x", { clientId: COMPANY, name: "X" }, ctx(shree._id))).status).toBe(403);
    expect((await call(discountPOST, "POST", "/x", { clientId: COMPANY, amount: 100, reason: "x" }, ctx(shreeA._id))).status).toBe(403);
  });

  it("staff with manageContractors work with contractors only, never their own contract", async () => {
    as(staffSession(KIRAN));
    const list = await call(payeesGET, "GET", `/api/payees${q()}`);
    expect(list.body.data.items.map((p: any) => p.name)).toEqual(["Ramesh K"]);
    expect((await call(payeeGET, "GET", "/x", undefined, ctx(shree._id))).status).toBe(404);
    const ok = await pay({ payeeId: String(ramesh._id), amount: 100_000, allocations: [{ billId: String(workA._id) }], paidBy: { type: "pool" } });
    expect(ok.status).toBe(200);
    expect((await pay({ payeeId: String(shree._id), amount: 100_000, allocations: [{ billId: String(shreeB._id) }] })).status).toBe(403);
    expect((await call(reversePOST, "POST", "/x", { clientId: COMPANY, reason: "x" }, ctx(firstPayment._id))).status).toBe(403);
    // his own contract
    await Payee.updateOne({ _id: ramesh._id }, { $set: { staffId: oid(KIRAN) } });
    expect((await pay({ payeeId: String(ramesh._id), amount: 100_000, allocations: [{ billId: String(workA._id) }] })).status).toBe(403);
  });
});

describe("GET /api/payments/overview", () => {
  it("shows what you owe, what is overdue, and paid this month", async () => {
    const { status, body } = await call(overviewGET, "GET", `/api/payments/overview${q()}`);
    expect(status).toBe(200);
    // open bills: Shree A 90,000 + B 50,000, Patil 25,000, Ramesh 80,000 (the 20,000 work bill waits for approval)
    expect(body.data).toMatchObject({
      owe: 9_000_000 + 5_000_000 + 2_500_000 + 8_000_000,
      overdue: 9_000_000,
      next7Days: 0,
      awaitingApproval: 2_000_000,
      paidThisMonth: 1_000_000,
      vendors: { due: 16_500_000 },
      contractors: { due: 8_000_000 },
    });
    expect(body.data.noDate).toBe(body.data.owe - body.data.overdue - body.data.next7Days - body.data.later);
  });

  it("can be limited to one site", async () => {
    const { body } = await call(overviewGET, "GET", `/api/payments/overview${q(`&projectId=${SITE_B}`)}`);
    expect(body.data.owe).toBe(5_000_000);
  });

  it("'You owe' equals the sum of all vendor and contractor accounts", async () => {
    const overview = (await call(overviewGET, "GET", `/api/payments/overview${q()}`)).body.data;
    const vendors = (await call(payeesGET, "GET", `/api/payees${q("&type=vendor")}`)).body.data.items;
    const contractors = (await call(payeesGET, "GET", `/api/payees${q("&type=contractor")}`)).body.data.items;
    expect(overview.owe).toBe(sumDue(vendors) + sumDue(contractors));
  });
});

describe("GET /api/payments", () => {
  it("lists payments in pages, newest first, with the bills each covered", async () => {
    for (let i = 0; i < 4; i++) {
      await recordPayment({ clientId: COMPANY, payeeId: shree._id, amount: 10_000, method: "cash", date: new Date(`2026-11-0${i + 1}`), allocations: [{ billId: shreeB._id }], actor: admin });
    }
    const page1 = (await call(paymentsGET, "GET", `/api/payments${q("&limit=3")}`)).body.data;
    expect(page1).toMatchObject({ page: 1, limit: 3, total: 6, hasMore: true });
    expect(page1.items).toHaveLength(3);
    expect(page1.items[0].payee).toMatchObject({ name: "Shree Traders", type: "vendor" });
    expect(page1.items[0].allocations[0]).toMatchObject({ billId: String(shreeA._id), amount: 1_000_000 });
    const page2 = (await call(paymentsGET, "GET", `/api/payments${q("&limit=3&page=2")}`)).body.data;
    expect(page2.items).toHaveLength(3);
    expect(page2.hasMore).toBe(false);
    const ids = [...page1.items, ...page2.items].map((p: any) => p.id);
    expect(new Set(ids).size).toBe(6);
  });

  it("filters by vendor, date and method, and adds up what it shows", async () => {
    const byPayee = (await call(paymentsGET, "GET", `/api/payments${q(`&payeeId=${patil._id}`)}`)).body.data;
    expect(byPayee.items.map((p: any) => p.amount)).toEqual([500_000]);
    expect(byPayee.sum).toBe(500_000);
    const byMethod = (await call(paymentsGET, "GET", `/api/payments${q("&method=cash")}`)).body.data;
    expect(byMethod.items).toHaveLength(1);
    const byDate = (await call(paymentsGET, "GET", `/api/payments${q("&from=2026-01-01&to=2026-01-31")}`)).body.data;
    expect(byDate.items).toHaveLength(1);
    expect((await call(paymentsGET, "GET", `/api/payments${q("&method=bitcoin")}`)).status).toBe(400);
  });

  it("shows a reversal and what it undid, and leaves it out of the sum", async () => {
    await call(reversePOST, "POST", "/x", { clientId: COMPANY, reason: "Wrong vendor" }, ctx(firstPayment._id));
    const data = (await call(paymentsGET, "GET", `/api/payments${q()}`)).body.data;
    const original = data.items.find((p: any) => p.id === String(firstPayment._id));
    const reversal = data.items.find((p: any) => p.reversesId === String(firstPayment._id));
    expect(original.reversed).toBe(true);
    expect(reversal).toMatchObject({ isReversal: true, reason: "Wrong vendor" });
    expect(data.sum).toBe(500_000); // only Patil's is left
  });

  it("a partner sees only payments on their site", async () => {
    await recordPayment({ clientId: COMPANY, payeeId: shree._id, amount: 100_000, method: "cash", allocations: [{ billId: shreeB._id }], actor: admin });
    as(staffSession(SUNIL));
    const data = (await call(paymentsGET, "GET", `/api/payments${q()}`)).body.data;
    expect(data.items.map((p: any) => p.amount).sort((a: number, b: number) => a - b)).toEqual([500_000, 1_000_000]);
    expect(data.items.flatMap((p: any) => p.allocations.map((a: any) => a.projectId))).toEqual(expect.not.arrayContaining([SITE_B]));
  });
});

describe("POST /api/payments", () => {
  it("records a payment against picked bills", async () => {
    const { status, body } = await pay({ payeeId: String(shree._id), amount: 2_000_000, allocations: [{ billId: String(shreeA._id) }], reference: "UTR1", note: "Part", requestId: "r1" });
    expect(status).toBe(200);
    expect(body.data).toMatchObject({ amount: 2_000_000, method: "upi", advance: 0 });
    expect((await Bill.findById(shreeA._id).lean())!.paid).toBe(3_000_000);
  });

  it("saves a repeat of the same requestId once and gives the first answer", async () => {
    const body = { payeeId: String(shree._id), amount: 100_000, allocations: [{ billId: String(shreeB._id) }], requestId: "same" };
    const first = await pay(body);
    const again = await pay(body);
    expect(again.body.data.id).toBe(first.body.data.id);
    expect(await PayeePayment.countDocuments({ requestId: "same" })).toBe(1);
    expect((await Bill.findById(shreeB._id).lean())!.paid).toBe(100_000);
  });

  it("keeps money above the due only as an advance, for a site", async () => {
    const tooMuch = await pay({ payeeId: String(patil._id), amount: 9_000_000, allocations: [{ billId: String(patilA._id) }] });
    expect(tooMuch.status).toBe(400);
    const advance = await pay({ payeeId: String(patil._id), amount: 9_000_000, allocations: [{ billId: String(patilA._id) }], asAdvance: true, advanceProjectId: SITE_A, paidBy: { type: "pool" } });
    expect(advance.status).toBe(200);
    expect(advance.body.data.advance).toBe(9_000_000 - 2_500_000);
  });

  it("checks the input", async () => {
    expect((await pay({ payeeId: String(shree._id), amount: 12.5, allocations: [{ billId: String(shreeA._id) }] })).status).toBe(400);
    expect((await pay({ payeeId: String(shree._id), amount: 100, method: "bitcoin", allocations: [{ billId: String(shreeA._id) }] })).status).toBe(400);
    expect((await pay({ payeeId: "nope", amount: 100 })).status).toBe(400);
    expect((await pay({ payeeId: String(shree._id), amount: 100, allocations: [{ billId: String(shreeA._id) }], date: "not a date" })).status).toBe(400);
  });
});

describe("GET /api/payments/[id]", () => {
  it("gives one payment with its bills and who recorded it", async () => {
    const { status, body } = await call(paymentGET, "GET", "/x", undefined, ctx(firstPayment._id));
    expect(status).toBe(200);
    expect(body.data).toMatchObject({ amount: 1_000_000, method: "upi", payee: { name: "Shree Traders" }, paidByName: "Pool", reversed: false });
    expect(body.data.allocations).toEqual([expect.objectContaining({ billId: String(shreeA._id), amount: 1_000_000, kind: "material" })]);
  });
  it("a partner can't open a payment of another site, and staff nothing", async () => {
    const onB = (await recordPayment({ clientId: COMPANY, payeeId: shree._id, amount: 100_000, method: "cash", allocations: [{ billId: shreeB._id }], actor: admin })).payment;
    as(staffSession(SUNIL));
    expect((await call(paymentGET, "GET", "/x", undefined, ctx(onB._id))).status).toBe(404);
    expect((await call(paymentGET, "GET", "/x", undefined, ctx(firstPayment._id))).status).toBe(200);
    as(staffSession(MEENA));
    expect((await call(paymentGET, "GET", "/x", undefined, ctx(firstPayment._id))).status).toBe(403);
    as(shopSession);
    expect((await call(paymentGET, "GET", "/x", undefined, ctx(firstPayment._id))).status).toBe(403);
  });
});

describe("POST /api/payments/[id]/reverse", () => {
  it("the owner reverses a payment, with a reason, once", async () => {
    const reverse = () => call(reversePOST, "POST", "/x", { clientId: COMPANY, reason: "Paid twice" }, ctx(firstPayment._id));
    const first = await reverse();
    expect(first.status).toBe(200);
    expect(first.body.data).toMatchObject({ isReversal: true, reversesId: String(firstPayment._id), reason: "Paid twice" });
    expect((await Bill.findById(shreeA._id).lean())!.paid).toBe(0);
    expect((await reverse()).status).toBe(409);
  });
  it("needs a reason, and the payment must exist", async () => {
    expect((await call(reversePOST, "POST", "/x", { clientId: COMPANY, reason: " " }, ctx(firstPayment._id))).status).toBe(400);
    expect((await call(reversePOST, "POST", "/x", { clientId: COMPANY, reason: "x" }, ctx(new Types.ObjectId()))).status).toBe(404);
  });
});

describe("GET /api/payees and /api/payees/[id]", () => {
  it("lists vendors or contractors with their balances", async () => {
    const all = (await call(payeesGET, "GET", `/api/payees${q()}`)).body.data;
    expect(all.items.map((p: any) => p.name).sort()).toEqual(["Patil Cement", "Ramesh K", "Shree Traders"]);
    const shreeRow = all.items.find((p: any) => p.name === "Shree Traders");
    expect(shreeRow.balance).toMatchObject({ billed: 15_000_000, paid: 1_000_000, due: 14_000_000, advance: 0 });
    const vendors = (await call(payeesGET, "GET", `/api/payees${q("&type=vendor")}`)).body.data;
    expect(vendors.items.map((p: any) => p.type)).toEqual(["vendor", "vendor"]);
    const named = (await call(payeesGET, "GET", `/api/payees${q("&q=patil")}`)).body.data;
    expect(named.items.map((p: any) => p.name)).toEqual(["Patil Cement"]);
    const paged = (await call(payeesGET, "GET", `/api/payees${q("&limit=2")}`)).body.data;
    expect(paged).toMatchObject({ total: 3, hasMore: true });
    // pay-by dates: Shree's Site A bill is overdue
    expect(shreeRow).toMatchObject({ overdue: 9_000_000 });
    expect(new Date(shreeRow.nextDue).getUTCFullYear()).toBe(2020);
    expect(all.items.find((p: any) => p.name === "Patil Cement")).toMatchObject({ overdue: 0 });
    // biggest due first
    const byDue = (await call(payeesGET, "GET", `/api/payees${q("&sort=due")}`)).body.data;
    expect(byDue.items.map((p: any) => p.name)).toEqual(["Shree Traders", "Ramesh K", "Patil Cement"]);
  });

  it("does not list a payee that was merged away", async () => {
    await Payee.updateOne({ _id: patil._id }, { $set: { mergedInto: shree._id } });
    const names = (await call(payeesGET, "GET", `/api/payees${q()}`)).body.data.items.map((p: any) => p.name);
    expect(names).not.toContain("Patil Cement");
  });

  it("gives one account: bills, payments and balance", async () => {
    const { body } = await call(payeeGET, "GET", `/api/payees/${shree._id}${q()}`, undefined, ctx(shree._id));
    const d = body.data;
    expect(d.payee).toMatchObject({ name: "Shree Traders", type: "vendor" });
    expect(d.balance).toMatchObject({ due: 14_000_000, paid: 1_000_000 });
    expect(d.bills.items).toHaveLength(2);
    expect(d.bills.items[0]).toMatchObject({ total: expect.any(Number), paid: expect.any(Number), due: expect.any(Number), status: "open" });
    expect(d.payments.items).toHaveLength(1);
    expect(d.payments.items[0].amount).toBe(1_000_000);
    expect(d.bills).toMatchObject({ page: 1, hasMore: false });
  });

  it("the account also gives dues by site, the materials bought, and what each site's payment goes through", async () => {
    await mongoose.connection.collection("bills").updateOne(
      { _id: shreeA._id }, { $set: { items: [{ name: "Cement", unit: "bags", qty: 100, amount: 6_000_000, batchId: oid("64b000000000000000000d01") }, { name: "Sand", unit: "brass", qty: 5, amount: 4_000_000, batchId: oid("64b000000000000000000d02") }] } }
    );
    const d = (await call(payeeGET, "GET", `/api/payees/${shree._id}${q()}`, undefined, ctx(shree._id))).body.data;
    expect(d.dueBySite.map((s: any) => [s.projectId, s.billed, s.paid, s.due])).toEqual([[SITE_A, 10_000_000, 1_000_000, 9_000_000], [SITE_B, 5_000_000, 0, 5_000_000]].sort((a: any, b: any) => b[3] - a[3]));
    expect(d.materials).toEqual([{ name: "Cement", unit: "bags", qty: 100, amount: 6_000_000 }, { name: "Sand", unit: "brass", qty: 5, amount: 4_000_000 }]);
    // only bills that cover stock can be paid through the material payment today
    expect(d.payTargets).toEqual([{ projectId: SITE_A, projectName: expect.anything(), due: 9_000_000, batchIds: ["64b000000000000000000d01", "64b000000000000000000d02"] }]);
    // a partner sees only their site
    as(staffSession(SUNIL));
    const mine = (await call(payeeGET, "GET", `/api/payees/${shree._id}${q()}`, undefined, ctx(shree._id))).body.data;
    expect(mine.dueBySite.map((s: any) => s.projectId)).toEqual([SITE_A]);
  });

  it("404 for a payee of another company", async () => {
    const other = await Payee.create({ clientId: oid(OTHER_COMPANY), type: "vendor", name: "Else" });
    expect((await call(payeeGET, "GET", `/api/payees/${other._id}${q()}`, undefined, ctx(other._id))).status).toBe(404);
  });
});

describe("PATCH /api/payees/[id]", () => {
  it("edits name, phone and UPI id", async () => {
    const { status, body } = await call(payeePATCH, "PATCH", "/x", { clientId: COMPANY, name: "Shree Traders & Co", phone: "9999900000", upiId: "shree@upi" }, ctx(shree._id));
    expect(status).toBe(200);
    expect(body.data).toMatchObject({ name: "Shree Traders & Co", phone: "9999900000", upiId: "shree@upi" });
    expect((await Payee.findById(shree._id).lean())!.nameKey).toBe("shree traders & co");
  });
  it("refuses a name another vendor has, and an empty name", async () => {
    expect((await call(payeePATCH, "PATCH", "/x", { clientId: COMPANY, name: "patil  cement" }, ctx(shree._id))).status).toBe(409);
    expect((await call(payeePATCH, "PATCH", "/x", { clientId: COMPANY, name: "  " }, ctx(shree._id))).status).toBe(400);
  });

  it("merges one vendor into another: bills and payments move, nothing is lost", async () => {
    const before = await call(overviewGET, "GET", `/api/payments/overview${q()}`);
    const { status, body } = await call(payeePATCH, "PATCH", "/x", { clientId: COMPANY, mergeInto: String(shree._id) }, ctx(patil._id));
    expect(status).toBe(200);
    expect(body.data.mergedInto).toBe(String(shree._id));
    expect(await Bill.countDocuments({ payeeId: patil._id })).toBe(0);
    expect(await PayeePayment.countDocuments({ payeeId: patil._id })).toBe(0);
    expect(await Bill.countDocuments({ payeeId: shree._id })).toBe(3);
    const after = await call(overviewGET, "GET", `/api/payments/overview${q()}`);
    expect(after.body.data.owe).toBe(before.body.data.owe);
    expect(after.body.data.paidThisMonth).toBe(before.body.data.paidThisMonth);
  });
  it("won't merge a contractor, a different type, a shop, or a payee into itself", async () => {
    const merge = (from: any, into: any) => call(payeePATCH, "PATCH", "/x", { clientId: COMPANY, mergeInto: String(into._id) }, ctx(from._id));
    expect((await merge(ramesh, shree)).status).toBe(409);
    expect((await merge(shree, ramesh)).status).toBe(409);
    expect((await merge(shree, shree)).status).toBe(400);
    await Payee.updateOne({ _id: patil._id }, { $set: { vendorId: new Types.ObjectId() } });
    expect((await merge(patil, shree)).status).toBe(409);
  });
});

describe("POST /api/bills/[id]/discount", () => {
  it("the owner rounds off a bill, with a reason", async () => {
    const { status, body } = await call(discountPOST, "POST", "/x", { clientId: COMPANY, amount: 50_000, reason: "Round off" }, ctx(shreeA._id));
    expect(status).toBe(200);
    expect(body.data).toMatchObject({ discount: 50_000, due: 8_950_000 });
    const overview = await call(overviewGET, "GET", `/api/payments/overview${q()}`);
    expect(overview.body.data.owe).toBe(9_000_000 - 50_000 + 5_000_000 + 2_500_000 + 8_000_000);
  });
  it("needs a reason and refuses more than is due", async () => {
    expect((await call(discountPOST, "POST", "/x", { clientId: COMPANY, amount: 50_000, reason: "" }, ctx(shreeA._id))).status).toBe(400);
    expect((await call(discountPOST, "POST", "/x", { clientId: COMPANY, amount: 99_999_999, reason: "x" }, ctx(shreeA._id))).status).toBe(409);
  });
});

describe("GET /api/payments/other-costs (equipment and other costs, read only)", () => {
  it("lists them with their date and amount in paise, in pages", async () => {
    await mongoose.connection.collection("equipment").insertOne({
      type: "Mixer", projectId: oid(SITE_A), projectName: "A", totalCost: 12000, status: "active", createdAt: new Date("2026-12-03"),
    });
    await mongoose.connection.collection("othercosts").insertOne({
      title: "Permit", amount: 500, projectId: oid(SITE_A), entityType: "project", entityId: oid(SITE_A), entityModel: "Projects", status: "active", addedAt: new Date("2026-12-04"),
    });
    await mongoose.connection.collection("othercosts").insertOne({
      title: "Cancelled", amount: 9, projectId: oid(SITE_A), entityType: "project", entityId: oid(SITE_A), entityModel: "Projects", status: "cancelled", addedAt: new Date("2026-12-05"),
    });
    const { status, body } = await call(otherCostsGET, "GET", `/api/payments/other-costs${q()}`);
    expect(status).toBe(200);
    expect(body.data.items.map((i: any) => [i.kind, i.title, i.amount])).toEqual([["other", "Permit", 50_000], ["equipment", "Mixer", 1_200_000]]);
    expect(body.data).toMatchObject({ total: 2, sum: 1_250_000, hasMore: false });
  });
});
