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

import { applyImport, type ProjectContext } from "./materialImportStore";
import { planImport } from "./materialImport";
import { GET as listMaterial } from "@/app/api/(Xsite)/material/route";
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import { COMPANY, SITE_A, cacheStore, call, readProject, seedProject } from "@/lib/testing/materialHarness";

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
  await seedProject(SITE_A);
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
