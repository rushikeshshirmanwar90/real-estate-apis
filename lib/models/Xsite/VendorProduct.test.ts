// VendorProduct and StockMovement schemas (plan step 8). validate() and the
// query middleware run without a database.
import { Types } from "mongoose";

jest.mock("@/lib/db", () => ({ __esModule: true, default: jest.fn(async () => undefined) }));

import { StockMovement } from "./StockMovement";
import { VendorProduct } from "./VendorProduct";

const vendorId = new Types.ObjectId();
const productId = new Types.ObjectId();

const product = (over: Record<string, unknown> = {}) =>
  new VendorProduct({
    vendorId,
    masterSku: "stl-tmt-bar-12-mm-fe-500d",
    name: "TMT Bar 12 mm Fe 500D",
    category: "Steel",
    subcategory: "TMT bars",
    grade: "Fe 500D",
    size: "12 mm",
    unit: "kg",
    reorderLevel: 500,
    ...over,
  });

const errorPaths = async (doc: { validate: () => Promise<void> }) => {
  try {
    await doc.validate();
    return [];
  } catch (caught) {
    const e = caught as { errors?: Record<string, unknown>; message: string };
    return Object.keys(e.errors ?? { [e.message]: 1 });
  }
};

describe("VendorProduct", () => {
  it("starts at zero stock, out of stock and unpriced (decision 11 Dec 2026)", async () => {
    const p = product();
    await p.validate();
    expect(p.qtyOnHand).toBe(0);
    expect(p.qtyReserved).toBe(0);
    expect(p.status).toBe("out");
    expect(p.price.amount).toBeNull();
    expect(p.price.gstRate).toBe(18);
    expect(p.isActive).toBe(true);
    expect(p.masterSku).toBe("STL-TMT-BAR-12-MM-FE-500D");
  });

  it("works out the status itself, whatever is sent", async () => {
    const p = product({ qtyOnHand: 2000, qtyReserved: 100, status: "out" });
    await p.validate();
    expect(p.status).toBe("available");
    p.qtyOnHand = 550;
    await p.validate();
    expect(p.status).toBe("low");
  });

  it("requires the basics and uses only known categories and app units", async () => {
    expect(await errorPaths(new VendorProduct({}))).toEqual(expect.arrayContaining(["vendorId", "name", "category", "unit"]));
    expect(await errorPaths(product({ category: "Groceries" }))).toContain("category");
    expect(await errorPaths(product({ unit: "nos" }))).toContain("unit"); // the plan's name; the app says "pieces"
  });

  it("keeps price in whole paise and GST on the allowed rates", async () => {
    expect(await errorPaths(product({ price: { amount: 6250, gstRate: 18 } }))).toEqual([]);
    expect(await errorPaths(product({ price: { amount: 62.5 } }))).toContain("price.amount");
    expect(await errorPaths(product({ price: { amount: -1 } }))).toContain("price.amount");
    expect(await errorPaths(product({ price: { amount: 100, gstRate: 7 } }))).toContain("price.gstRate");
  });

  it("refuses negative stock and more reserved than on hand", async () => {
    expect(await errorPaths(product({ qtyOnHand: -1 }))).toContain("qtyOnHand");
    expect(await errorPaths(product({ qtyOnHand: 10, qtyReserved: 11 }))).toContain("qtyReserved");
    expect(await errorPaths(product({ qtyOnHand: 0.5, qtyReserved: 0.25 }))).toEqual([]); // fractions are fine
  });

  it("defines the plan's indexes", () => {
    const indexes = VendorProduct.schema.indexes().map(([fields, options]) => ({ fields, options }));
    expect(indexes).toContainEqual({ fields: { vendorId: 1, category: 1 }, options: expect.anything() });
    expect(indexes).toContainEqual({
      fields: { vendorId: 1, masterSku: 1 },
      options: expect.objectContaining({ unique: true, partialFilterExpression: { masterSku: { $type: "string" } } }),
    });
    expect(indexes).toContainEqual({
      fields: { name: "text", brand: "text", grade: "text", searchTokens: "text" },
      options: expect.anything(),
    });
  });
});

describe("StockMovement", () => {
  const movement = (over: Record<string, unknown> = {}) =>
    new StockMovement({
      vendorId,
      productId,
      type: "inward",
      qty: 500,
      onHandChange: 500,
      reservedChange: 0,
      balanceAfter: 500,
      reservedAfter: 0,
      ...over,
    });

  it("accepts a movement that matches its type", async () => {
    const m = movement();
    await m.validate();
    expect(m.at).toBeInstanceOf(Date);
  });

  it("refuses changes that don't match the type", async () => {
    await expect(movement({ type: "inward", onHandChange: -500 }).validate()).rejects.toThrow(/doesn't match/);
    await expect(movement({ type: "dispatch", onHandChange: -10, reservedChange: 0 }).validate()).rejects.toThrow(/doesn't match/);
  });

  it("refuses impossible balances", async () => {
    await expect(movement({ balanceAfter: 5, reservedAfter: 10 }).validate()).rejects.toThrow(/less than the reserved/);
    expect(await errorPaths(movement({ qty: 0 }))).toContain("qty");
  });

  it("can't be changed or deleted afterwards (append-only history)", async () => {
    await expect(StockMovement.updateOne({ productId }, { qty: 1 })).rejects.toThrow(/can't be changed/);
    await expect(StockMovement.findOneAndUpdate({ productId }, { qty: 1 })).rejects.toThrow(/can't be changed/);
    await expect(StockMovement.deleteMany({ productId })).rejects.toThrow(/can't be changed/);
  });

  it("indexes history by vendor, product and time", () => {
    const indexes = StockMovement.schema.indexes().map(([fields]) => fields);
    expect(indexes).toContainEqual({ vendorId: 1, productId: 1, at: -1 });
  });
});
