/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-require-imports -- a plain Node script */
// The one-time script that marks the batches of orders received before the
// orderId marker existed (payments-plane.md, Step 3A R3 point 2).
import mongoose, { Types } from "mongoose";
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import { SITE_A, readProject, seedProject } from "@/lib/testing/materialHarness";

const { markOrderBatches } = require("./mark-order-batches.js");

jest.setTimeout(60_000);

const ORDER_OK = "64b000000000000000000f61";
const ORDER_GONE = "64b000000000000000000f62";
const CEMENT = "64b000000000000000000e01";
const SAND = "64b000000000000000000e02";
const STEEL = "64b000000000000000000e03";
const DELETED = "64b000000000000000000e04";

beforeAll(startTestDatabase);
afterAll(stopTestDatabase);

beforeEach(async () => {
  await clearTestDatabase();
  await seedProject(SITE_A, {
    batches: [
      { _id: CEMENT, qnt: 0, perUnitCost: 1000, totalCost: 0, billAmount: 10000, paymentStatus: "full", amountPaid: 10000 },
      { _id: SAND, name: "Sand", unit: "brass", qnt: 5, perUnitCost: 1000, paymentStatus: "unpaid", amountPaid: 0 },
      { _id: STEEL, name: "Steel", unit: "kg", qnt: 5, perUnitCost: 100 },
    ],
  });
  const orders = mongoose.connection.collection("materialorders");
  await orders.insertOne({ _id: new Types.ObjectId(ORDER_OK), orderNo: "VND-0001-000001", projectId: new Types.ObjectId(SITE_A), materialBatchIds: [CEMENT, SAND].map((id) => new Types.ObjectId(id)) });
  await orders.insertOne({ _id: new Types.ObjectId(ORDER_GONE), orderNo: "VND-0001-000002", projectId: new Types.ObjectId(SITE_A), materialBatchIds: [STEEL, DELETED].map((id) => new Types.ObjectId(id)) });
});

const markers = async () =>
  Object.fromEntries((await readProject(SITE_A)).MaterialAvailable.map((m: any) => [m.name, m.orderId ? String(m.orderId) : null]));

it("a dry run writes nothing and says what it would do", async () => {
  const report = await markOrderBatches(mongoose.connection.db, { apply: false });
  expect(report).toMatchObject({ orders: 2, toMark: 3, marked: 0 });
  expect(report.missing).toEqual([{ orderNo: "VND-0001-000002", batchIds: [DELETED] }]);
  expect(report.untracked).toEqual([{ orderNo: "VND-0001-000002", batchIds: [STEEL] }]);
  expect(await markers()).toEqual({ Cement: null, Sand: null, Steel: null });
});

it("--apply marks each batch with its order, and running it again changes nothing", async () => {
  expect(await markOrderBatches(mongoose.connection.db, { apply: true })).toMatchObject({ toMark: 3, marked: 3 });
  const once = await readProject(SITE_A);
  expect(await markers()).toEqual({ Cement: ORDER_OK, Sand: ORDER_OK, Steel: ORDER_GONE });

  expect(await markOrderBatches(mongoose.connection.db, { apply: true })).toMatchObject({ toMark: 0, marked: 0 });
  expect(await readProject(SITE_A)).toEqual(once);
});

it("never changes a marker that points to another order", async () => {
  await mongoose.connection.collection("projects").updateOne(
    { _id: new Types.ObjectId(SITE_A) },
    { $set: { "MaterialAvailable.$[b].orderId": new Types.ObjectId(ORDER_GONE) } },
    { arrayFilters: [{ "b._id": new Types.ObjectId(SAND) }] }
  );
  const report = await markOrderBatches(mongoose.connection.db, { apply: true });
  expect(report.conflicts).toEqual([{ orderNo: "VND-0001-000001", batchIds: [SAND] }]);
  expect((await markers()).Sand).toBe(ORDER_GONE);
});
