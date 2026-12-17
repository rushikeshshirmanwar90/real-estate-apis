/* eslint-disable @typescript-eslint/no-explicit-any -- route answers */
// Plan step 9: a purchase or a payment sent twice with the same requestId is saved once.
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

import { POST as pay } from "./payment/route";
import { POST as buy } from "./route";
import { POST as addStock } from "./add-stock/route";
import { MoneyRequest } from "@/lib/models/Xsite/MoneyRequest";
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import { COMPANY, SITE_A, call, readBatch, readProject, seedProject } from "@/lib/testing/materialHarness";

jest.setTimeout(60_000);
const CEMENT = "64b000000000000000000e01";
const unpaidCement = { _id: CEMENT, qnt: 100, perUnitCost: 350, contractor_name: "Shree Traders", paymentStatus: "unpaid" as const, amountPaid: 0 };

beforeAll(async () => {
  for (const level of ["log", "warn", "error"] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  await startTestDatabase();
  await MoneyRequest.syncIndexes();
});
afterAll(stopTestDatabase);
beforeEach(clearTestDatabase);

it("a material payment re-sent with the same requestId is paid once, and the answer repeats", async () => {
  await seedProject(SITE_A, { batches: [unpaidCement] });
  const send = () =>
    call(pay, "POST", "/api/material/payment", { projectId: SITE_A, clientId: COMPANY, materialIds: [CEMENT], amountPaid: 10000, requestId: "pay-1" });
  const first = await send();
  const second = await send();
  expect(first.status).toBe(200);
  expect(second).toEqual(first);
  expect((await readBatch(SITE_A, CEMENT)).amountPaid).toBe(10000);
});

it("without a requestId (an old app) each payment is applied", async () => {
  await seedProject(SITE_A, { batches: [unpaidCement] });
  const send = () => call(pay, "POST", "/api/material/payment", { projectId: SITE_A, clientId: COMPANY, materialIds: [CEMENT], amountPaid: 10000 });
  await send();
  await send();
  expect((await readBatch(SITE_A, CEMENT)).amountPaid).toBe(20000);
});

it("a purchase re-sent with the same requestId is saved once", async () => {
  await seedProject(SITE_A);
  const send = () =>
    call(buy, "POST", "/api/material", [
      { projectId: SITE_A, materialName: "Cement", unit: "bags", specs: {}, qnt: 50, perUnitCost: 350, requestId: "buy-1" },
    ]);
  const first = await send();
  const second = await send();
  expect(first.status).toBe(200);
  expect(second.body).toEqual(first.body);
  const cement = (await readProject(SITE_A)).MaterialAvailable.filter((m: any) => m.name === "Cement");
  expect(cement).toHaveLength(1);
  expect(cement[0].qnt).toBe(50);
});

it("add-stock re-sent with the same requestId adds the stock once", async () => {
  await seedProject(SITE_A, { batches: [{ ...unpaidCement }] });
  const send = () =>
    call(addStock, "POST", "/api/material/add-stock", { materialId: CEMENT, clientId: COMPANY, quantity: 10, perUnitCost: 350, contractor_name: "Shree Traders", requestId: "add-1" });
  const first = await send();
  const second = await send();
  expect(first.status).toBe(200);
  expect(second.status).toBe(200);
  expect((await readBatch(SITE_A, CEMENT)).qnt).toBe(110);
});
