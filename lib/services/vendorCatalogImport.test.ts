/* eslint-disable @typescript-eslint/no-explicit-any -- in-memory Mongo mocks */
// Catalogue import and the pre-filled list (plan step 11), with the real master
// list file, real input checks and real stock service; the database is in memory.

jest.mock("@/lib/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock("@/lib/utils/transaction-helper", () => ({
  withOptionalTransaction: (op: (s?: unknown) => Promise<unknown>) => op(undefined),
}));
jest.mock("@/lib/models/Xsite/VendorProduct", () => {
  const actual = jest.requireActual("@/lib/models/Xsite/VendorProduct");
  const { memoryCollection } = jest.requireActual("@/lib/testing/memoryMongo");
  const toDoc = (d: any) => {
    const doc = new actual.VendorProduct(d);
    doc.status = actual.computeStatus(doc);
    const err = doc.validateSync();
    if (err) throw err;
    return JSON.parse(JSON.stringify(doc.toObject()));
  };
  const uniqueBy = (d: any) => (typeof d.masterSku === "string" ? `${d.vendorId}|${d.masterSku}` : null);
  return { ...actual, VendorProduct: memoryCollection({ defaults: toDoc, uniqueBy }) };
});
jest.mock("@/lib/models/Xsite/StockMovement", () => {
  const actual = jest.requireActual("@/lib/models/Xsite/StockMovement");
  const { memoryCollection } = jest.requireActual("@/lib/testing/memoryMongo");
  return { ...actual, StockMovement: memoryCollection({ defaults: (d: any) => JSON.parse(JSON.stringify(new actual.StockMovement(d).toObject())) }) };
});

import { readFileSync } from "fs";
import path from "path";
import { StockMovement } from "@/lib/models/Xsite/StockMovement";
import { PRODUCT_UNITS, VendorProduct } from "@/lib/models/Xsite/VendorProduct";
import { masterItems, parseMasterCsv, searchMaster } from "./materialsMaster";
import { addMasterItems, importCatalogCsv, planCatalogCsv } from "./vendorCatalogImport";
import { VENDOR_CATEGORIES } from "./vendorService";

const products = VendorProduct as any;
const movements = StockMovement as any;
const VENDOR = "64b000000000000000000f01";
const OTHER = "64b000000000000000000f02";
const MASTER_TEXT = readFileSync(path.join(process.cwd(), "data", "materials-master.csv"), "utf8");

const mine = () => products.docs.filter((d: any) => String(d.vendorId) === VENDOR);
const byName = (name: string) => mine().find((d: any) => d.name === name);
const run = (text: string) => importCatalogCsv({ vendorId: VENDOR, text, byUserId: "64b000000000000000000003" });

const HEADER = "masterSku,name,category,unit,brand,price,gstRate,qtyOnHand,reorderLevel,searchTokens";

beforeEach(() => {
  products.reset();
  movements.reset();
});

describe("the materials master list", () => {
  it("reads every row of data/materials-master.csv with a known unit and category", () => {
    const items = parseMasterCsv(MASTER_TEXT);
    expect(items).toHaveLength(2469);
    for (const item of items) {
      expect(PRODUCT_UNITS).toContain(item.unit);
      expect(VENDOR_CATEGORIES).toContain(item.category);
    }
    expect(items.filter((i) => i.core)).toHaveLength(340);
  });

  it("finds items by local words and size", () => {
    expect(searchMaster({ q: "siment" }).length).toBeGreaterThan(0);
    expect(searchMaster({ q: "opc 53", category: "Cement" }).every((i) => i.category === "Cement")).toBe(true);
  });
});

describe("planCatalogCsv", () => {
  it("needs a header naming the columns", () => {
    expect(planCatalogCsv("a,b\n1,2")).toMatchObject({ ok: false });
    expect(planCatalogCsv(`${HEADER}\n`)).toMatchObject({ ok: false, message: expect.stringContaining("no rows") });
    expect(planCatalogCsv('name\n"unclosed')).toMatchObject({ ok: false });
  });

  it("reports bad lines with their line number and keeps the rest", () => {
    const plan = planCatalogCsv(
      [
        HEADER,
        ",Red Bricks,Bricks & Blocks,pieces,,9,,1000,,",
        ",Red Bricks,Bricks & Blocks,nos,,9,,1000,,", // same item (nos = pieces)
        ",Fly Ash Bricks,Bricks & Blocks,pieces,,nine,,,,",
        ",Grey Blocks,Bricks & Blocks,pieces,,,,-5,,",
        ",,,,,,,,,",
      ].join("\n")
    );
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.rows.map((r) => r.row)).toEqual([2]);
    expect(plan.errors.map((e) => e.row)).toEqual([3, 4, 5, 6]);
    expect(plan.errors[0].message).toContain("line 2");
  });
});

describe("importCatalogCsv", () => {
  const file = [
    HEADER,
    "CEM-OPC-53-GRADE-CEMENT-50-KG,,,,,380,,120,,", // master item: the list fills in the rest
    ',Local River Sand,Aggregates,brass,,"4,500",5,3,1,reti',
  ].join("\n");

  it("adds new items, fills master items in and records opening stock", async () => {
    const result = await run(file);
    expect(result).toMatchObject({ ok: true, added: 2, updated: 0, stockChanged: 0, errorCount: 0 });

    const cement = byName("OPC 53 Grade Cement (50 kg)");
    expect(cement).toMatchObject({ masterSku: "CEM-OPC-53-GRADE-CEMENT-50-KG", category: "Cement", unit: "bags", qtyOnHand: 120 });
    expect(cement.price).toMatchObject({ amount: 38000, gstRate: 18 });
    expect(cement.searchTokens.length).toBeGreaterThan(0);

    const sand = byName("Local River Sand");
    expect(sand).toMatchObject({ unit: "brass", qtyOnHand: 3, reorderLevel: 1, status: "available", searchTokens: ["reti"] });
    expect(sand.price).toMatchObject({ amount: 450000, gstRate: 5 });

    expect(movements.docs.map((m: any) => [m.type, m.qty])).toEqual([["inward", 120], ["inward", 3]]);
  });

  it("updates instead of duplicating when the same file comes again", async () => {
    await run(file);
    const again = await run(file);
    expect(again).toMatchObject({ ok: true, added: 0, updated: 2, stockChanged: 0 });
    expect(mine()).toHaveLength(2);
    expect(movements.docs).toHaveLength(2);
  });

  it("treats a new stock count as a correction, never below reserved stock", async () => {
    await run(file);
    byName("Local River Sand").qtyReserved = 2;
    const result = await run(
      [HEADER, "CEM-OPC-53-GRADE-CEMENT-50-KG,,,,,,,100,,", ",Local River Sand,Aggregates,brass,,,,1,,"].join("\n")
    );
    expect(result).toMatchObject({ ok: true, stockChanged: 1, errorCount: 1 });
    if (!result.ok) return;
    expect(result.errors[0]).toMatchObject({ row: 3, message: expect.stringContaining("held for open orders") });
    expect(byName("OPC 53 Grade Cement (50 kg)").qtyOnHand).toBe(100);
    expect(byName("Local River Sand").qtyOnHand).toBe(3);
    expect(movements.docs.at(-1)).toMatchObject({ type: "adjust", qty: -20, note: "Stock count from import" });
  });

  it("leaves saved values alone where a cell is blank", async () => {
    await run(file);
    await run([HEADER, ",Local River Sand,,brass,UltraSand,,,,,"].join("\n"));
    const sand = byName("Local River Sand");
    expect(sand).toMatchObject({ brand: "UltraSand", category: "Aggregates", qtyOnHand: 3 });
    expect(sand.price.amount).toBe(450000);
  });

  it("brings back a deleted product", async () => {
    await run(file);
    byName("Local River Sand").isActive = false;
    await run(file);
    expect(byName("Local River Sand").isActive).toBe(true);
    expect(mine()).toHaveLength(2);
  });

  it("skips rows that fail the product checks and says why", async () => {
    const result = await run([HEADER, ",Gold Paint,Jewellery,liters,,100,,,,", ",Wire,Electrical,furlong,,,,,,"].join("\n"));
    expect(result).toMatchObject({ ok: true, added: 0, errorCount: 2 });
    if (!result.ok) return;
    expect(result.errors.map((e) => e.row)).toEqual([2, 3]);
  });

  it("never touches another vendor's products", async () => {
    products.insert({ vendorId: OTHER, name: "Local River Sand", category: "Aggregates", unit: "brass", qtyOnHand: 9, qtyReserved: 0, isActive: true });
    await run(file);
    expect(products.docs.filter((d: any) => String(d.vendorId) === OTHER)[0].qtyOnHand).toBe(9);
    expect(mine()).toHaveLength(2);
  });

  it("imports the whole master list file in one go", async () => {
    const result = await run(MASTER_TEXT);
    expect(result).toMatchObject({ ok: true, added: 2469, errorCount: 0 });
  });
});

describe("addMasterItems (the pre-filled list)", () => {
  it("adds the everyday items of the shop's categories at 0 stock", async () => {
    const result = await addMasterItems({ vendorId: VENDOR, categories: ["Cement"], coreOnly: true });
    const expected = masterItems().filter((i) => i.category === "Cement" && i.core).length;
    expect(result).toEqual({ added: expected, skipped: 0 });
    expect(mine().every((p: any) => p.category === "Cement" && p.qtyOnHand === 0 && p.status === "out")).toBe(true);
    expect(movements.docs).toHaveLength(0);
  });

  it("adds nothing twice, and doesn't bring back deleted items", async () => {
    await addMasterItems({ vendorId: VENDOR, categories: ["Cement"], coreOnly: true });
    mine()[0].isActive = false;
    const again = await addMasterItems({ vendorId: VENDOR, categories: ["Cement"], coreOnly: true });
    expect(again.added).toBe(0);
    expect(mine().filter((p: any) => !p.isActive)).toHaveLength(1);
  });

  it("can add the full list for a category", async () => {
    const result = await addMasterItems({ vendorId: VENDOR, categories: ["Roofing"], coreOnly: false });
    expect(result.added).toBe(masterItems().filter((i) => i.category === "Roofing").length);
  });
});
