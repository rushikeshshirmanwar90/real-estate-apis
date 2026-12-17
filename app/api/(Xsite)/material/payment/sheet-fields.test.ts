/* eslint-disable @typescript-eslint/no-explicit-any -- route answers */
// Step 15: the payment sheet sends how, when and which reference; the money record keeps them.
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

import { POST as pay } from "./route";
import { Bill } from "@/lib/models/Xsite/Bill";
import { PayeePayment } from "@/lib/models/Xsite/PayeePayment";
import { mirrorPurchase } from "@/lib/services/money/mirror";
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import { COMPANY, SITE_A, call, readBatch, seedProject } from "@/lib/testing/materialHarness";

jest.setTimeout(60_000);
const CEMENT = "64b000000000000000000e01";

beforeAll(async () => {
  for (const level of ["log", "warn", "error"] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  await startTestDatabase();
  await Promise.all([Bill.syncIndexes(), PayeePayment.syncIndexes()]);
});
afterAll(stopTestDatabase);
beforeEach(async () => {
  await clearTestDatabase();
  await seedProject(SITE_A, { batches: [{ _id: CEMENT, qnt: 100, perUnitCost: 350, contractor_name: "Shree Traders", paymentStatus: "unpaid", amountPaid: 0 }] });
  await mirrorPurchase({ clientId: COMPANY, projectId: SITE_A, anchorId: "act1", lines: [{ batchId: CEMENT, name: "Cement", unit: "bags", qty: 100, rate: 350, amount: 35000, vendorName: "Shree Traders", paid: 0 }] });
});

const send = (extra: Record<string, unknown>) =>
  call(pay, "POST", "/api/material/payment", { projectId: SITE_A, clientId: COMPANY, materialIds: [CEMENT], amountPaid: 10000, ...extra });

it("keeps the method, date, reference and note of the payment", async () => {
  const res = await send({ method: "upi", paymentDate: "2026-12-10", reference: "UTR998", note: "First part", requestId: "s1" });
  expect(res.status).toBe(200);
  const p = (await PayeePayment.findOne({}).lean()) as any;
  expect(p).toMatchObject({ amount: 1_000_000, method: "upi", reference: "UTR998", note: "First part" });
  expect(new Date(p.date).toISOString().slice(0, 10)).toBe("2026-12-10");
  expect((await readBatch(SITE_A, CEMENT)).amountPaid).toBe(10000);
});

it("an old app (no method, no date) still saves as before, and a bad method or future date is ignored", async () => {
  await send({});
  await send({ method: "bitcoin", paymentDate: "2999-01-01" });
  const rows = (await PayeePayment.find({}).lean()) as any[];
  expect(rows).toHaveLength(2);
  expect(rows.every((r) => r.method === "other")).toBe(true);
  expect(rows.every((r) => new Date(r.date).getFullYear() < 2100)).toBe(true);
});
