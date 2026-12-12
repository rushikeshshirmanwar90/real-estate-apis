jest.mock("@/lib/db", () => ({ __esModule: true, default: jest.fn(async () => undefined) }));

import { getMasterItem } from "./materialsCatalogue";
import { newCustomProduct, newFromCatalogue, priceWithGst, productChanges, toProductRow } from "./vendorProducts";

const ultratech = getMasterItem("CEM-ULTRATECH-OPC-53-CEMENT-50-KG")!;

describe("newFromCatalogue", () => {
  it("takes the product's identity from the catalogue, at zero stock and no price", () => {
    const parsed = newFromCatalogue(ultratech);
    expect(parsed).toMatchObject({
      ok: true,
      value: {
        masterSku: "CEM-ULTRATECH-OPC-53-CEMENT-50-KG",
        name: "UltraTech OPC 53 Cement (50 kg)",
        category: "Cement",
        brand: "UltraTech",
        unit: "bags",
        price: { amount: null, gstRate: 18, inclGst: false },
        reorderLevel: 50,
        openingStock: 0,
      },
    });
  });

  it("takes the vendor's price, low-stock level and opening stock", () => {
    const parsed = newFromCatalogue(ultratech, { price: { amount: 41000, gstRate: 18 }, reorderLevel: 100, openingStock: 250 });
    expect(parsed.ok && parsed.value).toMatchObject({ price: { amount: 41000, asOf: expect.any(Date) }, reorderLevel: 100, openingStock: 250 });
  });

  it("won't let the vendor change what the catalogue defines, or set stock directly", () => {
    expect(newFromCatalogue(ultratech, { name: "Cheap Cement" })).toMatchObject({ ok: false, field: "name" });
    expect(newFromCatalogue(ultratech, { unit: "kg" })).toMatchObject({ ok: false, field: "unit" });
    expect(newFromCatalogue(ultratech, { name: ultratech.name })).toMatchObject({ ok: true }); // same value is fine
    expect(newFromCatalogue(ultratech, { qtyOnHand: 500 })).toMatchObject({ ok: false, field: "stock" });
  });

  it("checks price, GST and quantities", () => {
    expect(newFromCatalogue(ultratech, { price: { amount: 410.5 } })).toMatchObject({ ok: false, field: "price.amount" });
    expect(newFromCatalogue(ultratech, { price: { amount: 41000, gstRate: 7 } })).toMatchObject({ ok: false, field: "price.gstRate" });
    expect(newFromCatalogue(ultratech, { price: 410 })).toMatchObject({ ok: false, field: "price" });
    expect(newFromCatalogue(ultratech, { openingStock: -1 })).toMatchObject({ ok: false, field: "openingStock" });
    expect(newFromCatalogue(ultratech, { reorderLevel: "x" })).toMatchObject({ ok: false, field: "reorderLevel" });
  });
});

describe("newCustomProduct", () => {
  it("accepts the vendor's own product", () => {
    const parsed = newCustomProduct({
      name: "  Local  Red   Bricks ",
      category: "Bricks & Blocks",
      unit: "pieces",
      size: "9 inch",
      price: { amount: 800, gstRate: 12 },
      hsn: "6901",
    });
    expect(parsed).toMatchObject({
      ok: true,
      value: { name: "Local Red Bricks", category: "Bricks & Blocks", unit: "pieces", size: "9 inch", price: { amount: 800, gstRate: 12 }, hsn: "6901" },
    });
    expect(parsed.ok && parsed.value.masterSku).toBeUndefined();
  });

  it("requires a name, a known category and an app unit", () => {
    expect(newCustomProduct({ name: "X", category: "Cement", unit: "bags" })).toMatchObject({ ok: false, field: "name" });
    expect(newCustomProduct({ name: "Sand", category: "Food", unit: "bags" })).toMatchObject({ ok: false, field: "category" });
    expect(newCustomProduct({ name: "Sand", category: "Aggregates", unit: "nos" })).toMatchObject({ ok: false, field: "unit" });
    expect(newCustomProduct({ name: "Sand", category: "Aggregates", unit: "brass", hsn: "12" })).toMatchObject({ ok: false, field: "hsn" });
  });
});

describe("productChanges", () => {
  const catalogueProduct = { masterSku: "CEM-X", unit: "bags", qtyOnHand: 0, qtyReserved: 0, name: "UltraTech OPC 53 Cement (50 kg)" };
  const customProduct = { masterSku: null, unit: "pieces", qtyOnHand: 0, qtyReserved: 0, name: "Local Bricks" };

  it("lets catalogue products change price, GST, low-stock level and HSN only", () => {
    const parsed = productChanges(catalogueProduct, { price: { amount: 42000, gstRate: 18 }, reorderLevel: 20, hsn: "2523" });
    expect(parsed).toMatchObject({ ok: true, value: { set: { "price.amount": 42000, "price.gstRate": 18, reorderLevel: 20, hsn: "2523" } } });
    expect(parsed.ok && parsed.value.set["price.asOf"]).toBeInstanceOf(Date);
    expect(productChanges(catalogueProduct, { name: "Other" })).toMatchObject({ ok: false, field: "name" });
    expect(productChanges(catalogueProduct, { name: catalogueProduct.name, reorderLevel: 5 })).toMatchObject({ ok: true });
  });

  it("lets custom products change their details, and clear optional ones", () => {
    expect(productChanges(customProduct, { name: "Wire-cut Bricks", brand: "", size: "230 mm" })).toMatchObject({
      ok: true,
      value: { set: { name: "Wire-cut Bricks", size: "230 mm" }, unset: ["brand"] },
    });
  });

  it("won't change the unit while there is stock, or touch stock fields", () => {
    expect(productChanges({ ...customProduct, qtyOnHand: 5 }, { unit: "kg" })).toMatchObject({ ok: false, field: "unit" });
    expect(productChanges(customProduct, { unit: "kg" })).toMatchObject({ ok: true });
    expect(productChanges(customProduct, { qtyOnHand: 9 })).toMatchObject({ ok: false, field: "stock" });
    expect(productChanges(customProduct, { masterSku: "CEM-X" })).toMatchObject({ ok: false, field: "masterSku" });
    expect(productChanges(customProduct, {})).toMatchObject({ ok: false, field: "body" });
  });

  it("can take a price off (back to not priced)", () => {
    expect(productChanges(customProduct, { price: { amount: null } })).toMatchObject({ ok: true, value: { set: { "price.amount": null } } });
  });
});

describe("prices and rows", () => {
  it("works out the price with GST", () => {
    expect(priceWithGst({ amount: 41000, gstRate: 18, inclGst: false })).toBe(48380);
    expect(priceWithGst({ amount: 48380, gstRate: 18, inclGst: true })).toBe(48380);
    expect(priceWithGst({ amount: null, gstRate: 18 })).toBeNull();
  });

  it("returns free stock and the catalogue flag", () => {
    expect(toProductRow({ _id: "p1", masterSku: "CEM-X", name: "C", category: "Cement", unit: "bags", qtyOnHand: 100, qtyReserved: 30, status: "available" })).toMatchObject({
      _id: "p1",
      fromCatalogue: true,
      freeQty: 70,
      price: { amount: null },
      priceWithGst: null,
      isActive: true,
    });
  });
});
