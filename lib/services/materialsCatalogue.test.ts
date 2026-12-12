// The catalogue service on the real data/materials-master.csv
import { getCatalogue, getMasterItem, searchCatalogue } from "./materialsCatalogue";

describe("materials catalogue", () => {
  it("loads the whole master list with its category tree", () => {
    const { items, tree } = getCatalogue();
    expect(items.length).toBe(2469);
    expect(tree).toHaveLength(14);
    expect(tree.reduce((n, c) => n + c.subcategories.length, 0)).toBe(106);
    expect(tree.find((c) => c.name === "Paints")?.subcategories.map((s) => s.name)).toEqual(
      expect.arrayContaining(["Interior emulsions", "Primers", "Wood finishes"])
    );
    // Counts add up
    for (const c of tree) expect(c.subcategories.reduce((n, s) => n + s.count, 0)).toBe(c.count);
  });

  it("finds an item by SKU regardless of case and spaces", () => {
    expect(getMasterItem(" cem-ultratech-opc-53-cement-50-kg ")).toMatchObject({
      name: "UltraTech OPC 53 Cement (50 kg)",
      category: "Cement",
      unit: "bags",
      gstRate: 18,
      core: false,
    });
    expect(getMasterItem("NOPE")).toBeUndefined();
    expect(getMasterItem(42)).toBeUndefined();
  });

  it("searches every word across name, brand, grade, size and local words", () => {
    const tmt = searchCatalogue({ q: "12 mm tmt fe 500d", limit: 200 });
    expect(tmt.items.length).toBeGreaterThan(0);
    expect(tmt.items.every((i) => /12 mm/.test(i.name) && /TMT/i.test(i.name))).toBe(true);

    // Local word for steel bars
    const saria = searchCatalogue({ q: "saria", limit: 200 });
    expect(saria.total).toBeGreaterThan(100);
    expect(saria.items.every((i) => i.category === "Steel")).toBe(true);

    expect(searchCatalogue({ q: "reti" }).items.some((i) => i.name === "River Sand")).toBe(true);
    expect(searchCatalogue({ q: "ultratech 53" }).items.map((i) => i.masterSku)).toContain("CEM-ULTRATECH-OPC-53-CEMENT-50-KG");
  });

  it("filters by category and subcategory, common items first", () => {
    const primers = searchCatalogue({ category: "Paints", subcategory: "Primers", limit: 200 });
    expect(primers.total).toBeGreaterThan(0);
    expect(primers.items.every((i) => i.subcategory === "Primers")).toBe(true);

    const cement = searchCatalogue({ category: "Cement", limit: 200 }).items;
    const firstNonCore = cement.findIndex((i) => !i.core);
    expect(cement.slice(firstNonCore).some((i) => i.core)).toBe(false);
  });

  it("pages through results", () => {
    const page1 = searchCatalogue({ category: "Steel", limit: 50, page: 1 });
    const page2 = searchCatalogue({ category: "Steel", limit: 50, page: 2 });
    expect(page1.total).toBe(376);
    expect(page1.items).toHaveLength(50);
    expect(page2.items[0].masterSku).not.toBe(page1.items[0].masterSku);
    expect(searchCatalogue({ limit: 5000 }).limit).toBe(200); // capped
  });
});
