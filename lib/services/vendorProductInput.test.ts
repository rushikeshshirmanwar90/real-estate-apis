import { normalizeUnit, parseProductDetails, parseQty, parseSearchTokens, toProductJson } from "./vendorProductInput";

const base = { name: "TMT Bar Fe 500D 12 mm", category: "Steel", unit: "kg" };

describe("normalizeUnit", () => {
  it("accepts the app's units and common spellings", () => {
    expect(normalizeUnit("bags")).toBe("bags");
    expect(normalizeUnit(" Bag ")).toBe("bags");
    expect(normalizeUnit("Nos")).toBe("pieces");
    expect(normalizeUnit("cft")).toBe("cubic feet");
    expect(normalizeUnit("Sq Ft")).toBe("sqft");
    expect(normalizeUnit("litre")).toBe("liters");
    expect(normalizeUnit("tonne")).toBe("tons");
    expect(normalizeUnit("furlong")).toBeNull();
    expect(normalizeUnit(5)).toBeNull();
  });
});

describe("parseQty", () => {
  it("takes numbers and numeric text from 0, kept to 3 decimals", () => {
    expect(parseQty("12.5")).toBe(12.5);
    expect(parseQty(0)).toBe(0);
    expect(parseQty(1.23456)).toBe(1.235);
    expect(parseQty(-1)).toBeNull();
    expect(parseQty("abc")).toBeNull();
    expect(parseQty(1e9)).toBeNull();
  });
});

describe("parseSearchTokens", () => {
  it("lowercases, splits and de-duplicates", () => {
    expect(parseSearchTokens("Saria, saria  sariya")).toEqual(["saria", "sariya"]);
    expect(parseSearchTokens(["Reti", "", 5])).toEqual(["reti"]);
    expect(parseSearchTokens(42)).toBeNull();
  });
});

describe("parseProductDetails (create)", () => {
  it("accepts a product and fills in defaults", () => {
    const r = parseProductDetails({ ...base, unit: "Kgs", masterSku: "stl-tmt-12", searchTokens: "saria" });
    expect(r).toEqual({
      ok: true,
      value: expect.objectContaining({
        name: "TMT Bar Fe 500D 12 mm",
        category: "Steel",
        unit: "kg",
        masterSku: "STL-TMT-12",
        specs: {},
        reorderLevel: 0,
        searchTokens: ["saria"],
        price: {},
      }),
    });
  });

  it("requires name, a listed category and a known unit", () => {
    expect(parseProductDetails({ ...base, name: "" })).toMatchObject({ ok: false, field: "name" });
    expect(parseProductDetails({ ...base, category: "Food" })).toMatchObject({ ok: false, field: "category" });
    expect(parseProductDetails({ ...base, unit: "furlong" })).toMatchObject({ ok: false, field: "unit" });
  });

  it("checks price in paise, GST slab and HSN", () => {
    expect(parseProductDetails({ ...base, price: { amount: 6250, gstRate: 18, inclGst: false } })).toMatchObject({
      ok: true,
      value: { price: { amount: 6250, gstRate: 18, inclGst: false } },
    });
    expect(parseProductDetails({ ...base, price: { amount: 62.5 } })).toMatchObject({ ok: false, field: "price.amount" });
    expect(parseProductDetails({ ...base, price: { gstRate: 7 } })).toMatchObject({ ok: false, field: "price.gstRate" });
    expect(parseProductDetails({ ...base, price: { inclGst: "yes" } })).toMatchObject({ ok: false, field: "price.inclGst" });
    expect(parseProductDetails({ ...base, hsn: "72AB" })).toMatchObject({ ok: false, field: "hsn" });
    expect(parseProductDetails({ ...base, hsn: "7214" })).toMatchObject({ ok: true, value: { hsn: "7214" } });
  });

  it("cleans specs and strips operator characters from text", () => {
    const r = parseProductDetails({ ...base, brand: "{$gt: ''}Tata", specs: { "dia.mm": 12, Grade: "Fe 500D", empty: "" } });
    expect(r).toMatchObject({ ok: true, value: { brand: "gt: ''Tata", specs: { "dia mm": "12", Grade: "Fe 500D" } } });
    expect(parseProductDetails({ ...base, specs: ["a"] })).toMatchObject({ ok: false, field: "specs" });
  });
});

describe("parseProductDetails (edit)", () => {
  it("returns only the fields sent", () => {
    expect(parseProductDetails({ reorderLevel: "25" }, { partial: true })).toEqual({ ok: true, value: { reorderLevel: 25 } });
  });

  it("uses null to clear optional text", () => {
    expect(parseProductDetails({ brand: "" }, { partial: true })).toEqual({ ok: true, value: { brand: null } });
  });

  it("ignores masterSku on edits and refuses an empty price change", () => {
    expect(parseProductDetails({ masterSku: "X" }, { partial: true })).toEqual({ ok: true, value: {} });
    expect(parseProductDetails({ price: {} }, { partial: true })).toMatchObject({ ok: false, field: "price.amount" });
  });
});

describe("toProductJson", () => {
  it("adds free quantity and fills empty fields with null", () => {
    const json = toProductJson({ _id: "p1", name: "Cement", category: "Cement", unit: "bags", qtyOnHand: 50, qtyReserved: 12.5, status: "available" });
    expect(json).toMatchObject({ _id: "p1", qtyFree: 37.5, brand: null, price: { amount: null, gstRate: 18, inclGst: false }, images: [] });
  });
});
