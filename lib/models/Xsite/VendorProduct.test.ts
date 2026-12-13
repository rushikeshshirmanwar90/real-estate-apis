import { StockMovement } from "./StockMovement";
import { VendorProduct } from "./VendorProduct";

// Schema checks only: validateSync() needs no database connection.
const valid = (overrides: Record<string, unknown> = {}) => ({
  vendorId: "64b000000000000000000f01",
  name: "OPC 53 Grade Cement (50 kg)",
  category: "Cement",
  unit: "bags",
  ...overrides,
});
const errorsOf = (data: Record<string, unknown>) => Object.keys(new VendorProduct(data).validateSync()?.errors ?? {});

describe("VendorProduct model", () => {
  it("accepts a product and fills in the defaults", () => {
    const p = new VendorProduct(valid({ masterSku: " cem-opc-53 " }));
    expect(p.validateSync()).toBeUndefined();
    expect(p.masterSku).toBe("CEM-OPC-53");
    expect(p.qtyOnHand).toBe(0);
    expect(p.qtyReserved).toBe(0);
    expect(p.price.gstRate).toBe(18);
    expect(p.price.inclGst).toBe(false);
    expect(p.isActive).toBe(true);
    expect(p.status).toBe("out");
  });

  it("requires vendor, name, category and unit", () => {
    const missing = errorsOf({});
    for (const path of ["vendorId", "name", "category", "unit"]) expect(missing).toContain(path);
  });

  it("only takes the app's material units", () => {
    expect(errorsOf(valid({ unit: "kg" }))).toEqual([]);
    expect(errorsOf(valid({ unit: "nos" }))).toContain("unit");
  });

  it("keeps price in whole paise and checks the GST slab", () => {
    expect(errorsOf(valid({ price: { amount: 38000, gstRate: 28 } }))).toEqual([]);
    expect(errorsOf(valid({ price: { amount: 380.5 } }))).toContain("price.amount");
    expect(errorsOf(valid({ price: { gstRate: 7 } }))).toContain("price.gstRate");
  });

  it("refuses negative quantities and too many photos", () => {
    expect(errorsOf(valid({ qtyOnHand: -1 }))).toContain("qtyOnHand");
    expect(errorsOf(valid({ qtyReserved: -1 }))).toContain("qtyReserved");
    const photos = Array.from({ length: 6 }, (_, i) => ({ url: `https://x/${i}.jpg` }));
    expect(errorsOf(valid({ images: photos }))).toContain("images");
  });

  it("works out status in its validate hook", async () => {
    const p = new VendorProduct(valid({ qtyOnHand: 15, reorderLevel: 20, status: "available" }));
    await p.validate();
    expect(p.status).toBe("low");
  });

  it("has the indexes the plan needs", () => {
    const indexes = VendorProduct.schema.indexes().map(([fields]) => fields);
    expect(indexes).toContainEqual({ vendorId: 1, category: 1 });
    expect(indexes).toContainEqual({ vendorId: 1, masterSku: 1 });
    expect(indexes.some((f) => Object.values(f).includes("text"))).toBe(true);
  });
});

describe("StockMovement model", () => {
  const move = (overrides: Record<string, unknown> = {}) => ({
    vendorId: "64b000000000000000000f01",
    productId: "64b000000000000000000e01",
    type: "inward",
    qty: 10,
    balanceAfter: 10,
    reservedAfter: 0,
    ...overrides,
  });
  const errors = (d: Record<string, unknown>) => Object.keys(new StockMovement(d).validateSync()?.errors ?? {});

  it("accepts a movement and stamps the time", () => {
    const m = new StockMovement(move());
    expect(m.validateSync()).toBeUndefined();
    expect(m.at).toBeInstanceOf(Date);
  });

  it("refuses an unknown type, a zero change or a negative balance", () => {
    expect(errors(move({ type: "gift" }))).toContain("type");
    expect(errors(move({ qty: 0 }))).toContain("qty");
    expect(errors(move({ balanceAfter: -1 }))).toContain("balanceAfter");
  });

  it("is indexed for one product's history", () => {
    expect(StockMovement.schema.indexes().map(([f]) => f)).toContainEqual({ vendorId: 1, productId: 1, at: -1 });
  });
});
