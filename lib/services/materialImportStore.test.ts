/* eslint-disable @typescript-eslint/no-explicit-any -- stored documents and route answers */
// Excel material import against a real (in-memory) database: what it stores,
// what old and new apps then see, and when an import can be undone (Step 3A).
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
import { applyImport, undoImport, UndoBlockedError, type ProjectContext } from "./materialImportStore";
import { planImport } from "./materialImport";
import { GET as listMaterial, PATCH as editMaterial } from "@/app/api/(Xsite)/material/route";
import { POST as pay } from "@/app/api/(Xsite)/material/payment/route";
import { POST as transfer } from "@/app/api/(Xsite)/material/transfer/route";
import { POST as useStock } from "@/app/api/(Xsite)/material-usage/route";
import { clearTestDatabase, pauseAfterRead, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import { COMPANY, SITE_A, SITE_B, cacheStore, call, readProject, seedProject } from "@/lib/testing/materialHarness";

jest.setTimeout(60_000);

const ctx: ProjectContext = {
  projectId: SITE_A,
  projectName: "Site A",
  clientId: COMPANY,
  sections: [],
  miniSections: [],
  units: [],
};

const purchase = (row: number, extra: Record<string, unknown> = {}) => ({
  row,
  material: "Cement",
  unit: "bags",
  quantity: 10,
  rate: 400,
  vendor: "Shree Traders",
  ...extra,
});
const usage = (row: number, quantity: number, material = "Cement", unit = "bags") => ({ row, material, unit, quantity });

/** Plans and applies an import to Site A */
const importFile = async (purchases: any[], usages: any[] = []) => {
  const plan = planImport({ purchases, usages, sections: [], miniSections: [] });
  expect(plan.errors).toEqual([]);
  return applyImport(ctx, plan, "stock.xlsx", "admin@xsite.in");
};

const listIds = async (includeUsedUp: boolean) => {
  const query = `projectId=${SITE_A}&clientId=${COMPANY}&page=1&limit=100${includeUsedUp ? "&includeUsedUp=1" : ""}`;
  const res = await call(listMaterial, "GET", `/api/material?${query}`);
  return (res.body.MaterialAvailable ?? []).map((m: any) => `${m.name}:${m.qnt}`).sort();
};

beforeAll(async () => {
  for (const level of ["log", "warn", "error", "info"] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  await startTestDatabase();
});
afterAll(stopTestDatabase);
beforeEach(async () => {
  cacheStore.clear();
  await clearTestDatabase();
  await seedProject(SITE_A, { spent: 1000 });
});

describe("a purchase fully used in the file", () => {
  it("is stored at 0 with its vendor, bill and payment while money is due, and hidden from old apps", async () => {
    await importFile(
      [
        purchase(2, { amountPaid: 1000 }),
        purchase(3, { material: "Sand", unit: "brass", amountPaid: 4000 }),
        purchase(4, { material: "Steel", unit: "kg" }),
      ],
      [usage(2, 10), usage(3, 10, "Sand", "brass"), usage(4, 10, "Steel", "kg")]
    );

    const stored = (await readProject(SITE_A)).MaterialAvailable;
    // Part-paid cement stays; fully paid sand and untracked steel are left out, as before
    expect(stored).toEqual([
      expect.objectContaining({
        name: "Cement", qnt: 0, totalCost: 4000, contractor_name: "Shree Traders", amountPaid: 1000, paymentStatus: "partial",
      }),
    ]);

    expect(await listIds(false)).toEqual([]);
    expect(await listIds(true)).toEqual(["Cement:0"]);
  });
});

describe("undoing an import", () => {
  const batchOf = async (name: string) => (await readProject(SITE_A)).MaterialAvailable.find((m: any) => m.name === name);
  const undoError = async (importId: string) => {
    const error = await undoImport(importId).then(() => null, (e) => e);
    expect(error).toBeInstanceOf(UndoBlockedError);
    return (error as Error).message;
  };
  const twoMaterials = () =>
    importFile(
      [purchase(2, { amountPaid: 1000 }), purchase(3, { material: "Sand", unit: "brass", rate: 5000 })],
      [usage(2, 4)]
    );

  it("removes everything the import added when nothing changed since", async () => {
    const record = await twoMaterials();
    const undone = await undoImport(String(record._id));
    expect(undone).toMatchObject({ status: "undone" });
    const project = await readProject(SITE_A);
    expect(project.MaterialAvailable).toEqual([]);
    expect(project.MaterialUsed).toEqual([]);
    expect(project.spent).toBe(1000);
    expect(await mongoose.connection.collection("materialactivities").countDocuments({ importId: String(record._id) })).toBe(0);
  });

  it.each([
    ["paid", async () => {
      const cement = await batchOf("Cement");
      const res = await call(pay, "POST", "/api/material/payment", { projectId: SITE_A, clientId: COMPANY, materialIds: [String(cement._id)], amountPaid: 500 });
      expect(res.status).toBe(200);
    }, /Cement \(bags\) was paid/],
    ["edited (vendor name only)", async () => {
      const sand = await batchOf("Sand");
      const res = await call(editMaterial, "PATCH", `/api/material?projectId=${SITE_A}&materialId=${sand._id}`, { contractor_name: "Shree Traders Pvt" });
      expect(res.status).toBe(200);
    }, /Sand \(brass\) was edited/],
    ["used", async () => {
      const sand = await batchOf("Sand");
      const res = await call(useStock, "POST", "/api/material-usage", { projectId: SITE_A, materialId: String(sand._id), qnt: 1, sectionId: "64b000000000000000000d01" });
      expect(res.status).toBe(200);
    }, /Sand \(brass\) was used/],
    ["moved", async () => {
      await seedProject(SITE_B);
      const sand = await batchOf("Sand");
      const res = await call(transfer, "POST", "/api/material/transfer", {
        fromProjectId: SITE_A, toProjectId: SITE_B, materialName: "Sand", unit: "brass", variantId: String(sand._id), quantity: 2, specs: {}, clientId: COMPANY,
      });
      expect(res.status).toBe(200);
    }, /Sand \(brass\) was moved to another site/],
  ])("is refused once an imported material was %s, and says which one", async (_label, change, message) => {
    const record = await twoMaterials();
    const before = await readProject(SITE_A);
    await change();
    const after = await readProject(SITE_A);
    expect(await undoError(String(record._id))).toMatch(message);
    expect(await readProject(SITE_A)).toEqual(after);
    expect(after.MaterialAvailable.length).toBe(before.MaterialAvailable.length);
  });

  it("is refused when a payment is saved between the undo's check and its delete", async () => {
    const record = await twoMaterials();
    const cement = await batchOf("Cement");
    const paused = pauseAfterRead("MaterialImport", 1);
    const undoing = undoImport(String(record._id)).then(() => null, (e) => e);
    await paused.reached;
    const paid = await call(pay, "POST", "/api/material/payment", { projectId: SITE_A, clientId: COMPANY, materialIds: [String(cement._id)], amountPaid: 500 });
    paused.open();
    expect(paid.status).toBe(200);
    expect(await undoing).toBeInstanceOf(UndoBlockedError);
    expect(await batchOf("Cement")).toMatchObject({ amountPaid: 1500 });
  });

  it("is refused once a fully used, unpaid purchase kept at 0 was paid", async () => {
    const record = await importFile([purchase(2, { amountPaid: 0 })], [usage(2, 10)]);
    const cement = await batchOf("Cement");
    await call(pay, "POST", "/api/material/payment", { projectId: SITE_A, clientId: COMPANY, materialIds: [String(cement._id)], amountPaid: 4000 });
    expect(await undoError(String(record._id))).toMatch(/Cement \(bags\) was paid/);
  });

  it("voids the import's own partnership ledger lines and closes its open promises", async () => {
    const record = await twoMaterials();
    const cement = await batchOf("Cement");
    const other = new Types.ObjectId();
    await mongoose.connection.collection("partnershiptransactions").insertMany([
      { kind: "payment", category: "material", amount: 1000, status: "active", source: { entity: "material", ids: [String(cement._id)] } },
      { kind: "payment", category: "material", amount: 700, status: "active", source: { entity: "material", ids: [String(other)] } },
    ]);
    await mongoose.connection.collection("paymentcommitments").insertMany([
      { entityType: "material", entityId: cement._id, status: "pending", amountDue: 3000 },
      { entityType: "material", entityId: other, status: "pending", amountDue: 700 },
    ]);

    await undoImport(String(record._id));

    const ledger = await mongoose.connection.collection("partnershiptransactions").find({}).sort({ amount: 1 }).toArray();
    expect(ledger.map((l) => [l.amount, l.status])).toEqual([[700, "active"], [1000, "void"]]);
    const promises = await mongoose.connection.collection("paymentcommitments").find({}).sort({ amountDue: 1 }).toArray();
    expect(promises.map((c) => [c.amountDue, c.status])).toEqual([[700, "pending"], [3000, "resolved"]]);
  });

  it("can't run twice", async () => {
    const record = await twoMaterials();
    const [first, second] = await Promise.all([undoImport(String(record._id)), undoImport(String(record._id)).catch((e) => e)]);
    expect([first, second].filter((r) => r && (r as any).status === "undone")).toHaveLength(1);
    expect((await readProject(SITE_A)).spent).toBe(1000);
  });

  describe("an import saved before Step 3A (only quantities were recorded)", () => {
    const makeLegacy = async (importId: string) =>
      mongoose.connection.collection("materialimports").updateOne(
        { _id: new Types.ObjectId(importId) },
        [{ $set: { stock: { $map: { input: "$stock", as: "s", in: { id: "$$s.id", qnt: "$$s.qnt" } } } } }]
      );

    it("can still be undone when its materials carry no payment", async () => {
      const record = await importFile([purchase(2)]);
      await makeLegacy(String(record._id));
      expect(await undoImport(String(record._id))).toMatchObject({ status: "undone" });
    });

    it("is refused when a material carries a payment, because a later payment can't be told apart", async () => {
      const record = await importFile([purchase(2, { amountPaid: 1000 })]);
      await makeLegacy(String(record._id));
      expect(await undoError(String(record._id))).toMatch(/Cement \(bags\).*before payments were tracked/);
    });
  });
});
