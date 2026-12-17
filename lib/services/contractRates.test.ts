import {
  amountOf, buildWorkItems, contractTotal, qtyOf, retentionOf, workBillLines, ContractRateError,
} from "./contractRates";

// The example of plan section 4: slab, plaster, tiles
const plan = [
  { name: "Slab", unit: "sqft", rate: 18000, qty: 5000 },
  { name: "Plaster", unit: "sqft", rate: 3500, qty: 12000 },
  { name: "Tiles", unit: "sqft", rate: 4500, qty: 4000 },
];

describe("contract rates", () => {
  it("works out each amount and the contract total in paise", () => {
    const items = buildWorkItems(plan);
    expect(items.map((i) => i.amount)).toEqual([90_000_000, 42_000_000, 18_000_000]);
    expect(contractTotal(items)).toBe(150_000_000); // ₹15,00,000
  });

  it("ignores an amount sent by the app for a rated work", () => {
    const [item] = buildWorkItems([{ name: "Slab", unit: "sqft", rate: 18000, qty: 10, amount: 1 }]);
    expect(item.amount).toBe(180_000);
  });

  it("a fixed work takes the amount typed", () => {
    const [item] = buildWorkItems([{ name: "Staircase", unit: "fixed", amount: 4_000_000 }]);
    expect(item).toMatchObject({ unit: "fixed", rate: 0, qty: 1, amount: 4_000_000 });
  });

  it("allows 2 decimals in a quantity and rounds each amount to a whole paisa", () => {
    expect(qtyOf(1250.5)).toBe(1250.5);
    expect(amountOf("sqft", 18000, 1250.5)).toBe(22_509_000);
    expect(amountOf("sqft", 3333, 0.33)).toBe(1100); // 1099.89
    expect(() => qtyOf(1.234)).toThrow(ContractRateError);
    expect(() => qtyOf(0)).toThrow("above 0");
    expect(() => qtyOf("abc")).toThrow(ContractRateError);
  });

  it("refuses a bad unit, a missing name, a rate that is not whole paise", () => {
    expect(() => buildWorkItems([{ name: "", unit: "sqft", rate: 100, qty: 1 }])).toThrow("name");
    expect(() => buildWorkItems([{ name: "X", unit: "yards", rate: 100, qty: 1 }])).toThrow("unit");
    expect(() => buildWorkItems([{ name: "X", unit: "sqft", rate: 10.5, qty: 1 }])).toThrow("rate");
    expect(() => buildWorkItems([{ name: "X", unit: "sqft", rate: 0, qty: 1 }])).toThrow("rate");
    expect(() => buildWorkItems([{ name: "X", unit: "fixed", amount: 0 }])).toThrow("amount");
    expect(() => buildWorkItems([{ name: "Slab", unit: "sqft", rate: 1, qty: 1 }, { name: " slab ", unit: "sqft", rate: 1, qty: 1 }])).toThrow("twice");
  });

  it("security money is a percent of the approved total, rounded to a paisa", () => {
    expect(retentionOf(34_000_000, 5)).toBe(1_700_000); // ₹17,000 of ₹3,40,000
    expect(retentionOf(1001, 2.5)).toBe(25);
    expect(retentionOf(34_000_000, 0)).toBe(0);
    expect(() => retentionOf(100, 101)).toThrow(ContractRateError);
  });

  it("a work bill copies the rate and keeps what was sent beside what was approved", () => {
    const items = buildWorkItems(plan).map((i, n) => ({ ...i, _id: `w${n}` }));
    const lines = workBillLines(items, [{ workItemId: "w0", qty: 1500 }, { workItemId: "w1", qty: 2000 }]);
    expect(lines.map((l) => [l.name, l.qty, l.rate, l.amount])).toEqual([
      ["Slab", 1500, 18000, 27_000_000],
      ["Plaster", 2000, 3500, 7_000_000],
    ]);
    expect(lines.reduce((s, l) => s + l.amount, 0)).toBe(34_000_000);
    expect(() => workBillLines(items, [{ workItemId: "nope", qty: 1 }])).toThrow("not in this contract");
    expect(() => workBillLines(items, [{ workItemId: "w0", qty: 1 }, { workItemId: "w0", qty: 1 }])).toThrow("twice");
  });

  it("a bill line for a fixed work needs an amount, and not more than what is left", () => {
    const items = buildWorkItems([{ name: "Staircase", unit: "fixed", amount: 4_000_000 }]).map((i) => ({ ...i, _id: "s1" }));
    expect(() => workBillLines(items, [{ workItemId: "s1" }])).toThrow("amount");
    const [line] = workBillLines(items, [{ workItemId: "s1", amount: 1_000_000 }]);
    expect(line).toMatchObject({ qty: 1, amount: 1_000_000, rate: 0 });
  });
});
