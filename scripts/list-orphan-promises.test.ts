/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-require-imports -- a plain Node script */
// The one-time check on old data (Step 5): open promises whose batch or contract is gone.
import mongoose, { Types } from "mongoose";
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import { COMPANY, SITE_A, seedProject } from "@/lib/testing/materialHarness";

const { listOrphanPromises } = require("./list-orphan-promises.js");

jest.setTimeout(60_000);

const ON_SITE = "64b000000000000000000e71";
const GONE = "64b000000000000000000e73";
const CONTRACT = "64b000000000000000000e75";
const CONTRACT_GONE = "64b000000000000000000e74";
const promise = (entityType: string, entityId: string, status = "pending") => ({
  clientId: new Types.ObjectId(COMPANY), projectId: new Types.ObjectId(SITE_A), projectName: "Site A",
  entityType, entityId: new Types.ObjectId(entityId), entityLabel: "x", amountDue: 100, totalCost: 100,
  commitmentDate: new Date("2026-12-20"), status, history: [],
});

beforeAll(startTestDatabase);
afterAll(stopTestDatabase);
beforeEach(clearTestDatabase);

it("lists open promises whose batch or contract is gone, and closes nothing", async () => {
  await seedProject(SITE_A, { batches: [{ _id: ON_SITE, qnt: 1, perUnitCost: 100, paymentStatus: "unpaid", amountPaid: 0 }] });
  await mongoose.connection.collection("contractors").insertOne({ _id: new Types.ObjectId(CONTRACT), projectId: new Types.ObjectId(SITE_A) });
  const promises = mongoose.connection.collection("paymentcommitments");
  await promises.insertMany([
    promise("material", ON_SITE),
    promise("material", GONE),
    promise("material", "64b000000000000000000e76", "resolved"),
    promise("contractor", CONTRACT),
    promise("contractor", CONTRACT_GONE, "overdue"),
  ]);

  const rows = await listOrphanPromises(mongoose.connection.db);
  expect(rows.map((r: any) => String(r.entityId)).sort()).toEqual([GONE, CONTRACT_GONE].sort());
  expect(await promises.countDocuments({ status: "resolved" })).toBe(1);
});
