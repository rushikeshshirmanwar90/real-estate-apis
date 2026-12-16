/* eslint-disable @typescript-eslint/no-explicit-any -- route answers */
// Step 3A: a material payment is never lost or counted twice, even when another
// payment, a purchase merge, an edit or a delete happens at the same moment.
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
  clientAccessError: () => null,
}));
jest.mock("@/lib/services/notificationService", () => ({
  notifyMaterialActivityCreated: jest.fn(async () => ({ success: true, deliveredCount: 0, recipientCount: 0, errors: [] })),
}));

import mongoose, { Types } from "mongoose";
import { POST as pay } from "./route";
import { POST as buy, PATCH as edit, DELETE as remove } from "../route";
import { POST as transfer } from "../transfer/route";
import { clearTestDatabase, holdReadsUntilAll, pauseAfterRead, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import { COMPANY, SITE_A, SITE_B, call, readBatch, readProject, seedProject } from "@/lib/testing/materialHarness";

jest.setTimeout(60_000);

const CEMENT = "64b000000000000000000e01";
const SPARE = "64b000000000000000000e02";

const payFor = (materialId: string, amountPaid: number, extra: Record<string, unknown> = {}) =>
  call(pay, "POST", "/api/material/payment", { projectId: SITE_A, clientId: COMPANY, materialIds: [materialId], amountPaid, ...extra });

const unpaidCement = { _id: CEMENT, qnt: 100, perUnitCost: 350, contractor_name: "Shree Traders", paymentStatus: "unpaid" as const, amountPaid: 0 };

beforeAll(async () => {
  for (const level of ["log", "warn", "error"] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  await startTestDatabase();
});
afterAll(stopTestDatabase);
beforeEach(clearTestDatabase);

describe("two payments at the same moment", () => {
  it("₹10,000 and ₹5,000 give ₹15,000 paid and ₹15,000 in the partnership ledger, recorded once each", async () => {
    await seedProject(SITE_A, { batches: [unpaidCement] });
    await mongoose.connection.collection("partnerships").insertOne({
      projectId: new Types.ObjectId(SITE_A),
      clientId: new Types.ObjectId(COMPANY),
      name: "Site A partnership",
      status: "active",
      partners: [],
    });

    const release = holdReadsUntilAll("Projects", 2);
    const results = await Promise.all([
      payFor(CEMENT, 10000, { paidBy: { type: "pool" } }),
      payFor(CEMENT, 5000, { paidBy: { type: "pool" } }),
    ]).finally(release);

    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(await readBatch(SITE_A, CEMENT)).toMatchObject({ amountPaid: 15000, paymentStatus: "partial" });
    const ledger = await mongoose.connection.collection("partnershiptransactions").find({}).toArray();
    expect(ledger.map((l) => l.amount).sort((a, b) => a - b)).toEqual([5000, 10000]);
  });
});

describe("due after some stock moved to another site", () => {
  it("is the original bill (billAmount) minus what was paid", async () => {
    // 100 bags at ₹350 bought, 40 moved away: totalCost 21,000, bill still 35,000
    await seedProject(SITE_A, {
      batches: [{ ...unpaidCement, qnt: 60, totalCost: 21000, billAmount: 35000, paymentStatus: "partial", amountPaid: 20000 }],
    });
    const res = await payFor(CEMENT, 20000);
    expect(res.status).toBe(200);
    expect(res.body.data.appliedAmount).toBe(15000);
    expect(await readBatch(SITE_A, CEMENT)).toMatchObject({ amountPaid: 35000, paymentStatus: "full" });
  });

  it("is still payable when the whole batch was moved (quantity 0)", async () => {
    await seedProject(SITE_A, {
      batches: [{ ...unpaidCement, qnt: 0, totalCost: 0, billAmount: 35000, paymentStatus: "unpaid", amountPaid: 0 }],
    });
    const res = await payFor(CEMENT, 35000);
    expect(res.status).toBe(200);
    expect(await readBatch(SITE_A, CEMENT)).toMatchObject({ amountPaid: 35000, paymentStatus: "full" });
  });
});

describe("a payment at the same moment as another change loses nothing", () => {
  it("…as a purchase merged into the same batch", async () => {
    await seedProject(SITE_A, { batches: [unpaidCement], spent: 35000 });
    const release = holdReadsUntilAll("Projects", 2);
    const [paid, bought] = await Promise.all([
      payFor(CEMENT, 10000),
      call(buy, "POST", "/api/material", {
        projectId: SITE_A, materialName: "Cement", unit: "bags", specs: {}, qnt: 50, perUnitCost: 350,
        contractor_name: "Shree Traders", paymentStatus: "partial", amountPaid: 2000, commitmentDate: "2026-12-30",
      }),
    ]).finally(release);

    expect(paid.status).toBe(200);
    expect(bought.body.results[0]).toMatchObject({ success: true, action: "merged" });
    // ₹10,000 paid on the batch + ₹2,000 paid with the new purchase
    expect(await readBatch(SITE_A, CEMENT)).toMatchObject({
      qnt: 150, totalCost: 52500, amountPaid: 12000, paymentStatus: "partial",
    });
  });

  it("…as an edit of the same batch", async () => {
    await seedProject(SITE_A, { batches: [unpaidCement], spent: 35000 });
    const release = holdReadsUntilAll("Projects", 2);
    const [paid, edited] = await Promise.all([
      payFor(CEMENT, 35000),
      call(edit, "PATCH", `/api/material?projectId=${SITE_A}&materialId=${CEMENT}`, { perUnitCost: 360 }),
    ]).finally(release);

    expect(paid.status).toBe(200);
    expect(edited.status).toBe(200);
    // The bill is now ₹36,000 and ₹35,000 was paid: part-paid, whatever the order
    expect(await readBatch(SITE_A, CEMENT)).toMatchObject({
      totalCost: 36000, amountPaid: 35000, paymentStatus: "partial",
    });
  });

  // The worst order every time: the other change reads, the payment is saved,
  // then the other change writes from what it read
  const payWhilePaused = async (nthRead: number, other: () => Promise<{ status: number; body: any }>) => {
    const paused = pauseAfterRead("Projects", nthRead);
    const otherDone = other();
    await paused.reached;
    const paid = await payFor(CEMENT, 10000);
    paused.open();
    return [paid, await otherDone] as const;
  };

  // POST reads the project once to check it, then again for the merge itself
  it.each([1, 2])("…when a merge writes after the payment was saved (paused after read %d)", async (nthRead) => {
    await seedProject(SITE_A, { batches: [unpaidCement], spent: 35000 });
    const [paid, bought] = await payWhilePaused(nthRead, () =>
      call(buy, "POST", "/api/material", {
        projectId: SITE_A, materialName: "Cement", unit: "bags", specs: {}, qnt: 50, perUnitCost: 350,
        contractor_name: "Shree Traders", paymentStatus: "partial", amountPaid: 2000, commitmentDate: "2026-12-30",
      })
    );
    expect(paid.status).toBe(200);
    expect(bought.body.results[0]).toMatchObject({ success: true, action: "merged" });
    expect(await readBatch(SITE_A, CEMENT)).toMatchObject({ qnt: 150, amountPaid: 12000, paymentStatus: "partial" });
  });

  it("…when an edit writes after the payment was saved", async () => {
    await seedProject(SITE_A, { batches: [unpaidCement], spent: 35000 });
    const [paid, edited] = await payWhilePaused(1, () =>
      call(edit, "PATCH", `/api/material?projectId=${SITE_A}&materialId=${CEMENT}`, { perUnitCost: 100 })
    );
    expect(paid.status).toBe(200);
    expect(edited.status).toBe(200);
    expect(await readBatch(SITE_A, CEMENT)).toMatchObject({ totalCost: 10000, amountPaid: 10000, paymentStatus: "full" });
  });

  it("…when a delete of another batch writes after the payment was saved", async () => {
    await seedProject(SITE_A, {
      batches: [unpaidCement, { _id: SPARE, name: "Sand", unit: "brass", qnt: 2, perUnitCost: 5000 }],
      spent: 45000,
    });
    const [paid, removed] = await payWhilePaused(1, () =>
      call(remove, "DELETE", `/api/material?projectId=${SITE_A}&materialId=${SPARE}`)
    );
    expect(paid.status).toBe(200);
    expect(removed.status).toBe(200);
    expect(await readBatch(SITE_A, CEMENT)).toMatchObject({ amountPaid: 10000 });
    expect(await readBatch(SITE_A, SPARE)).toBeNull();
    expect((await readProject(SITE_A)).spent).toBe(35000);
  });

  it("…as the delete of another batch", async () => {
    await seedProject(SITE_A, {
      batches: [unpaidCement, { _id: SPARE, name: "Sand", unit: "brass", qnt: 2, perUnitCost: 5000 }],
      spent: 45000,
    });
    const release = holdReadsUntilAll("Projects", 2);
    const [paid, removed] = await Promise.all([
      payFor(CEMENT, 10000),
      call(remove, "DELETE", `/api/material?projectId=${SITE_A}&materialId=${SPARE}`),
    ]).finally(release);

    expect(paid.status).toBe(200);
    expect(removed.status).toBe(200);
    expect(await readBatch(SITE_A, CEMENT)).toMatchObject({ amountPaid: 10000, paymentStatus: "partial" });
    expect(await readBatch(SITE_A, SPARE)).toBeNull();
  });

  // A transfer saves the bill in billAmount and lowers totalCost; a payment
  // that read the batch before must not use the old totalCost as the bill
  const move40 = () =>
    call(transfer, "POST", "/api/material/transfer", {
      fromProjectId: SITE_A, toProjectId: SITE_B, materialName: "Cement", unit: "bags", variantId: CEMENT,
      quantity: 40, specs: {}, clientId: COMPANY,
    });
  const afterPayAndMove = {
    qnt: 60, totalCost: 21000, billAmount: 35000, amountPaid: 10000, paymentStatus: "partial",
  };

  it("…as a transfer of the same batch", async () => {
    await seedProject(SITE_A, { batches: [unpaidCement], spent: 35000 });
    await seedProject(SITE_B);
    // The transfer reads both sites (2 reads), the payment reads Site A once
    const release = holdReadsUntilAll("Projects", 3);
    const [paid, moved] = await Promise.all([payFor(CEMENT, 10000), move40()]).finally(release);
    expect(paid.status).toBe(200);
    expect(moved.status).toBe(200);
    expect(await readBatch(SITE_A, CEMENT)).toMatchObject(afterPayAndMove);
  });

  it("…when a transfer writes after the payment was saved", async () => {
    await seedProject(SITE_A, { batches: [unpaidCement], spent: 35000 });
    await seedProject(SITE_B);
    const [paid, moved] = await payWhilePaused(1, move40);
    expect(paid.status).toBe(200);
    expect(moved.status).toBe(200);
    expect(await readBatch(SITE_A, CEMENT)).toMatchObject(afterPayAndMove);
  });

  it("…when the payment writes after a transfer was saved: it pays against the whole bill", async () => {
    await seedProject(SITE_A, { batches: [unpaidCement], spent: 35000 });
    await seedProject(SITE_B);
    const paused = pauseAfterRead("Projects", 1);
    const paying = payFor(CEMENT, 30000);
    await paused.reached;
    const moved = await move40();
    paused.open();
    const paid = await paying;
    expect(moved.status).toBe(200);
    expect(paid.status).toBe(200);
    // Bill ₹35,000: ₹30,000 is applied in full, though totalCost is now ₹21,000
    expect(paid.body.data.appliedAmount).toBe(30000);
    expect(await readBatch(SITE_A, CEMENT)).toMatchObject({ billAmount: 35000, amountPaid: 30000, paymentStatus: "partial" });
  });
});
