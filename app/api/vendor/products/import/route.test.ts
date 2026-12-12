// Spreadsheet import (plan step 11): preview, apply, export round trip.
// Real routes, sessions, catalogue matching and stock rules; in-memory storage; Redis off.

/* eslint-disable @typescript-eslint/no-explicit-any -- mocks */
const VENDOR_LOGIN = "64b000000000000000000a03";
const STAFF_LOGIN = "64b000000000000000000001";
const VENDOR = "64b000000000000000000fa1";
const chain = (value: unknown) => ({ select: () => chain(value), lean: async () => value });

jest.mock("@/lib/db", () => ({ __esModule: true, default: jest.fn(async () => undefined) }));
jest.mock("@/lib/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock("@/lib/redis", () => ({ client: null, safeRedisOperation: async (_op: unknown, fallback: unknown) => fallback }));
jest.mock("@/lib/utils/transaction-helper", () => ({
  withOptionalTransaction: (op: (s?: unknown) => Promise<unknown>) => op(undefined),
}));
jest.mock("@/lib/models/Xsite/LoginUsers", () => ({
  LoginUser: {
    findById: (id: string) =>
      chain(
        {
          [VENDOR_LOGIN]: { _id: VENDOR_LOGIN, email: "a@shop.in", userType: "vendor", tokenVersion: 0 },
          [STAFF_LOGIN]: { _id: STAFF_LOGIN, email: "staff@a.com", userType: "staff", tokenVersion: 0 },
        }[id] ?? null
      ),
  },
}));
jest.mock("@/lib/models/Xsite/Vendor", () => ({ Vendor: { findOne: () => chain({ _id: "64b000000000000000000fa1", status: "active" }) } }));
jest.mock("@/lib/models/users/Staff", () => ({ Staff: { findOne: () => chain({ _id: "s1", role: "site-engineer", clients: [] }) } }));

import { CatalogueItem } from "@/lib/models/Xsite/CatalogueItem";
import { StockMovement } from "@/lib/models/Xsite/StockMovement";
import { VendorProduct } from "@/lib/models/Xsite/VendorProduct";
import { signUserToken } from "@/lib/auth/session";
import { resetCatalogueCacheForTests } from "@/lib/services/catalogue";
import { installVendorMemory } from "@/test-utils/vendorMemory";
import { GET as template, POST as importFile } from "./route";
import { GET as exportCsv } from "../export/route";

let memory: ReturnType<typeof installVendorMemory>;
beforeAll(() => {
  memory = installVendorMemory(VendorProduct, StockMovement, CatalogueItem);
});

let cementId = "";
let removedId = "";
beforeEach(async () => {
  process.env.JWT_SECRET = "test-jwt-secret";
  memory.reset();
  resetCatalogueCacheForTests();
  // The shop already sells OPC 53 (100 bags, 30 reserved) and once sold PPC
  const [cement, removed] = await VendorProduct.create([
    { vendorId: VENDOR, masterSku: "CEM-OPC-53-GRADE-CEMENT-50-KG", name: "OPC 53 Grade Cement (50 kg)", category: "Cement", unit: "bags", qtyOnHand: 100, qtyReserved: 30, reorderLevel: 50, price: { amount: 40000, gstRate: 18 } },
    { vendorId: VENDOR, masterSku: "CEM-PPC-CEMENT-50-KG", name: "PPC Cement (50 kg)", category: "Cement", unit: "bags", qtyOnHand: 0, isActive: false },
  ]);
  cementId = String(cement._id);
  removedId = String(removed._id);
});

const token = (login = VENDOR_LOGIN) => signUserToken({ _id: login, tokenVersion: 0 });
const upload = async (csv: string, opts: { dryRun?: boolean; fileName?: string; login?: string } = {}) => {
  const form = new FormData();
  form.append("file", new Blob([csv], { type: "text/csv" }), opts.fileName ?? "products.csv");
  form.append("dryRun", String(!!opts.dryRun));
  const res = await importFile(
    new Request("http://localhost/api/vendor/products/import", {
      method: "POST",
      headers: { authorization: `Bearer ${token(opts.login)}` },
      body: form,
    }) as unknown as Parameters<typeof importFile>[0]
  );
  return { status: res.status, body: (await res.json()) as any };
};
const get = async (handler: any, url: string) => {
  const res = await handler(new Request(url, { headers: { authorization: `Bearer ${token()}` } }));
  return { status: res.status, text: await res.text(), type: res.headers.get("content-type") };
};

const FILE = [
  "masterSku,name,category,subcategory,brand,grade,size,unit,price,gstRate,qtyOnHand,reorderLevel,hsn",
  // 2: update: price and stock count for a product the shop has
  "CEM-OPC-53-GRADE-CEMENT-50-KG,,,,,,,,415,18,120,,",
  // 3: back in the shop (was removed), with stock
  "CEM-PPC-CEMENT-50-KG,,,,,,,,380,,40,,",
  // 4: a typed product that is in the Xsite list (matched, not duplicated)
  ",river sand,Aggregates,,,,,brass,\"4,500\",,12,2,",
  // 5: a product not in the catalogue: joins it for every shop
  ",Local Red Bricks,Bricks & Blocks,clay bricks,,,9 inch,nos,8,12,5000,1000,6901",
  // 6: unknown catalogue code
  "CEM-NOT-REAL,,,,,,,,1,,,,",
  // 7: bad category
  ",Steel Wool,Kitchen,,,,,kg,10,,,,",
  // 8: bad unit
  ",Some Sand,Aggregates,,,,,handful,10,,,,",
  // 9: bad price
  "STL-TMT-BAR-12-MM-FE-500D,,,,,,,,abc,,,,",
  // 10: same product as row 4
  ",River Sand,Aggregates,,,,,brass,4400,,,,",
  // 11: the TMT bar again with no numbers (row 9 is skipped, so this row adds it)
  "STL-TMT-BAR-12-MM-FE-500D,,,,,,,,,,,,",
].join("\n");

describe("POST /api/vendor/products/import", () => {
  it("previews every row without changing anything", async () => {
    const { status, body } = await upload(FILE, { dryRun: true });
    expect(status).toBe(200);
    expect(body.data.dryRun).toBe(true);
    expect(body.data.summary).toEqual({ rows: 10, add: 3, update: 2, unchanged: 0, errors: 5, addsToCatalogue: 1 });
    expect(body.message).toBe("Preview: 3 to add, 2 to update, 5 with problems");

    const byRow = Object.fromEntries(body.data.rows.map((r: any) => [r.row, r]));
    expect(byRow[2]).toMatchObject({ action: "update", changes: ["price", "stock 100 → 120"] });
    expect(byRow[3]).toMatchObject({ action: "update", changes: ["back in your products", "price", "stock 0 → 40"] });
    expect(byRow[4]).toMatchObject({ action: "add", masterSku: "AGG-RIVER-SAND", name: "River Sand", addsToCatalogue: false });
    expect(byRow[5]).toMatchObject({ action: "add", masterSku: null, name: "Local Red Bricks", addsToCatalogue: true });
    expect(byRow[6]).toMatchObject({ action: "error", field: "masterSku" });
    expect(byRow[7]).toMatchObject({ action: "error", field: "category" });
    expect(byRow[8]).toMatchObject({ action: "error", field: "unit" });
    expect(byRow[9]).toMatchObject({ action: "error", field: "price" });
    expect(byRow[10]).toMatchObject({ action: "error", message: "Same product as row 4" });

    // Nothing written
    expect(memory.products.size).toBe(2);
    expect(memory.movements).toHaveLength(0);
    expect(memory.catalogueItems.size).toBe(0);
    expect(memory.products.get(cementId).qtyOnHand).toBe(100);
  });

  it("applies the good rows and skips the ones with problems", async () => {
    const { status, body } = await upload(FILE);
    expect(status).toBe(200);
    expect(body.data.summary).toMatchObject({ add: 3, update: 2, errors: 5 });
    expect(body.message).toBe("Imported: 3 added, 2 updated, 5 with problems (skipped)");

    // Update: new price; stock counted to 120 through a correction (+20)
    expect(memory.products.get(cementId)).toMatchObject({ qtyOnHand: 120, qtyReserved: 30, price: { amount: 41500 } });
    // Restored with its stock
    expect(memory.products.get(removedId)).toMatchObject({ isActive: true, qtyOnHand: 40, price: { amount: 38000 } });

    const all = [...memory.products.values()];
    const sand = all.find((p) => p.masterSku === "AGG-RIVER-SAND");
    expect(sand).toMatchObject({ name: "River Sand", qtyOnHand: 12, reorderLevel: 2, price: { amount: 450000, gstRate: 5 }, status: "available" });
    const bricks = all.find((p) => p.name === "Local Red Bricks");
    expect(bricks).toMatchObject({ unit: "pieces", subcategory: "Clay bricks", qtyOnHand: 5000, price: { amount: 800, gstRate: 12 } });
    expect(bricks.masterSku).toMatch(/^BRK-S-LOCAL-RED-BRICKS/);
    expect(memory.catalogueItems.size).toBe(1);
    // Row 9 was skipped (bad price), so row 11 adds the TMT bar: zero stock, not priced yet
    expect(all.find((p) => p.masterSku === "STL-TMT-BAR-12-MM-FE-500D")).toMatchObject({ qtyOnHand: 0, status: "out", price: { amount: null } });

    // Every quantity is explained by the stock history
    const types = memory.movements.map((m) => `${m.type}:${m.onHandChange}`).sort();
    expect(types).toEqual(["adjust:20", "adjust:40", "inward:12", "inward:5000"].sort());
  });

  it("refuses a stock count below what is reserved for orders", async () => {
    const { body } = await upload("masterSku,qtyOnHand\nCEM-OPC-53-GRADE-CEMENT-50-KG,20");
    expect(body.data.rows[0]).toMatchObject({ action: "error", field: "qtyOnHand", message: expect.stringMatching(/below 30/) });
    expect(memory.products.get(cementId).qtyOnHand).toBe(100);
  });

  it("reports unchanged rows", async () => {
    const { body } = await upload("masterSku,price,qtyOnHand\nCEM-OPC-53-GRADE-CEMENT-50-KG,400,100");
    expect(body.data.summary).toMatchObject({ unchanged: 1, update: 0 });
  });

  it("asks for CSV instead of an Excel file, and is for vendors only", async () => {
    expect((await upload("x", { fileName: "products.xlsx" })).status).toBe(415);
    expect((await upload("price\n1")).body.message).toMatch(/masterSku column or a name column/);
    expect((await upload(FILE, { login: STAFF_LOGIN })).status).toBe(403);
  });
});

describe("template and export", () => {
  it("offers a template with an example of each kind of row", async () => {
    const { status, text, type } = await get(template, "http://localhost/api/vendor/products/import");
    expect(status).toBe(200);
    expect(type).toMatch(/text\/csv/);
    expect(text).toContain("masterSku,name,category");
    expect(text).toContain("Local Red Bricks");
  });

  it("exports the shop's products so the file can be edited and imported back", async () => {
    const exported = await get(exportCsv, "http://localhost/api/vendor/products/export");
    expect(exported.text).toContain("CEM-OPC-53-GRADE-CEMENT-50-KG,OPC 53 Grade Cement (50 kg),Cement");
    expect(exported.text).toContain(",400.00,18,100,50,");
    expect(exported.text).not.toContain("PPC Cement"); // removed products aren't exported

    // Importing the export unchanged changes nothing
    const { body } = await upload(exported.text);
    expect(body.data.summary).toMatchObject({ rows: 1, unchanged: 1, add: 0, update: 0, errors: 0 });
  });
});
