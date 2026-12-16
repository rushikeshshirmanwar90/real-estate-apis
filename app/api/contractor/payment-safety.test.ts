/* eslint-disable @typescript-eslint/no-explicit-any -- route answers */
// Step 3A, problem 5: two contractor payments saved at the same moment both count.
jest.mock("@/lib/db", () => ({ __esModule: true, default: jest.fn(async () => undefined) }));
jest.mock("@/lib/utils/redis-helpers", () => jest.requireActual("@/lib/testing/materialHarness").fakeRedisHelpers);
jest.mock("@/lib/auth", () => ({
  ...jest.requireActual("@/lib/auth"),
  checkValidClient: jest.fn(async () => jest.requireActual("@/lib/testing/materialHarness").ownerSession),
}));
jest.mock("@/lib/auth/session", () => ({
  ...jest.requireActual("@/lib/auth/session"),
  projectAccessError: async () => null,
  scopeAccessError: async () => null,
  recordAccessError: async () => null,
}));

import mongoose, { Types } from "mongoose";
import { PATCH } from "./route";
import { clearTestDatabase, holdReadsUntilAll, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import { COMPANY, SITE_A, call, seedProject } from "@/lib/testing/materialHarness";

jest.setTimeout(60_000);

const CONTRACT = "64b000000000000000000c51";
const STAFF = "64b000000000000000000c52";

const payContractor = (amount: number, extra: Record<string, unknown> = {}) =>
  call(PATCH, "PATCH", "/api/contractor", { contractorId: CONTRACT, action: "add_payment", amount, paymentType: "weekly", ...extra });
const readContract = () => mongoose.connection.collection("contractors").findOne({ _id: new Types.ObjectId(CONTRACT) });

beforeAll(async () => {
  for (const level of ["log", "warn", "error"] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  await startTestDatabase();
});
afterAll(stopTestDatabase);
beforeEach(async () => {
  await clearTestDatabase();
  await seedProject(SITE_A);
  await mongoose.connection.collection("contractors").insertOne({
    _id: new Types.ObjectId(CONTRACT),
    projectId: new Types.ObjectId(SITE_A),
    staffId: new Types.ObjectId(STAFF),
    contractType: "Civil Work",
    totalAmount: 100000,
    payments: [],
    totalPaid: 0,
    status: "active",
  });
});

it("₹10,000 and ₹5,000 at the same moment give ₹15,000 paid and both payments", async () => {
  const release = holdReadsUntilAll("Contractor", 2);
  const results = await Promise.all([payContractor(10000), payContractor(5000)]).finally(release);

  expect(results.map((r) => r.status)).toEqual([200, 200]);
  const contract: any = await readContract();
  expect(contract.totalPaid).toBe(15000);
  expect(contract.payments.map((p: any) => p.amount).sort((a: number, b: number) => a - b)).toEqual([5000, 10000]);
});

it("a final payment still completes the contract, as today", async () => {
  const res = await payContractor(100000, { paymentType: "final" });
  expect(res.status).toBe(200);
  expect(await readContract()).toMatchObject({ totalPaid: 100000, status: "completed" });
});

it("the partnership ledger gets the payment once, linked to its own payment entry", async () => {
  await mongoose.connection.collection("partnerships").insertOne({
    projectId: new Types.ObjectId(SITE_A), clientId: new Types.ObjectId(COMPANY), name: "P", status: "active", partners: [],
  });
  const release = holdReadsUntilAll("Contractor", 2);
  await Promise.all([
    payContractor(10000, { paidBy: { type: "pool" } }),
    payContractor(5000, { paidBy: { type: "pool" } }),
  ]).finally(release);

  const contract: any = await readContract();
  const ledger = await mongoose.connection.collection("partnershiptransactions").find({}).toArray();
  expect(ledger.map((l) => l.amount).sort((a, b) => a - b)).toEqual([5000, 10000]);
  for (const line of ledger) {
    const payment = contract.payments.find((p: any) => line.source.ids.includes(String(p._id)));
    expect(payment?.amount).toBe(line.amount);
  }
});

describe("wrong values are refused before anything is saved", () => {
  it.each([
    ["a date that isn't a date", { paymentDate: "someday" }],
    ["notes that aren't text", { notes: { $where: "1" } }],
    ["notes longer than 1,000 characters", { notes: "x".repeat(1001) }],
    ["an unknown payment type", { paymentType: "bonus" }],
    ["no payment type", { paymentType: undefined }],
  ])("%s gets 400", async (_label, extra) => {
    const res = await payContractor(1000, extra);
    expect(res.status).toBe(400);
    expect(await readContract()).toMatchObject({ totalPaid: 0, payments: [] });
  });

  it("accepts a real date and plain notes, and stores them (notes trimmed)", async () => {
    const res = await payContractor(1000, { paymentDate: "2026-12-10", notes: "  Slab payment " });
    expect(res.status).toBe(200);
    const contract: any = await readContract();
    expect(contract.payments[0]).toMatchObject({ amount: 1000, notes: "Slab payment", paymentDate: new Date("2026-12-10") });
  });
});
