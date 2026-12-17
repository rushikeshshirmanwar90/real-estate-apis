// Step 6: one material's purchases, by vendor. Amounts are whole paise.
import { buildMaterialPurchases, NOT_RECORDED, type LogPurchase } from "./materialPurchases";

const cement = { name: "Cement", unit: "bags", specs: { grade: "OPC 53" } };
const batch = (o: Record<string, unknown>) => ({ _id: String(o._id ?? Math.random()), ...cement, ...o });
const bought = (o: Partial<LogPurchase>): LogPurchase => ({ ...cement, date: "2026-12-02T08:00:00.000Z", ...o }) as LogPurchase;

// The cement example: ₹35,000 (₹20,000 paid) and ₹18,000 (all paid)
const shree = { contractor_name: "Shree Traders", perUnitCost: 350 };
const patil = { contractor_name: "Patil Cement", perUnitCost: 360 };
const log = [
  bought({ ...shree, qnt: 100, totalCost: 35000, date: "2026-12-02T08:00:00.000Z" }),
  bought({ ...patil, qnt: 50, totalCost: 18000, date: "2026-12-09T08:00:00.000Z" }),
];
const stock = (qShree: number, qPatil: number) => [
  batch({ ...shree, qnt: qShree, totalCost: 35000, paymentStatus: "partial", amountPaid: 20000 }),
  batch({ ...patil, qnt: qPatil, totalCost: 18000, paymentStatus: "full", amountPaid: 18000 }),
];
const build = (batches: any[], purchases: LogPurchase[], more: Record<string, unknown> = {}) =>
  buildMaterialPurchases({ material: cement, batches, log: purchases, view: "full", ...more } as any);

describe("buildMaterialPurchases: the cement example", () => {
  it.each([[100, 50], [40, 0], [0, 0]])("gives 2 vendors and ₹53,000 with %i and %i bags left", (a, b) => {
    const r: any = build(stock(a, b), log);
    expect(r.totals).toEqual({ vendors: 2, qty: 150, amount: 5300000, paid: 3800000, due: 1500000 });
    const [shreeRow, patilRow] = r.vendors;
    expect(shreeRow).toMatchObject({ name: "Shree Traders", qty: 100, avgRate: 35000, amount: 3500000, paid: 2000000, due: 1500000, lastBoughtAt: "2026-12-02" });
    expect(patilRow).toMatchObject({ name: "Patil Cement", amount: 1800000, paid: 1800000, due: 0, lastBoughtAt: "2026-12-09" });
    expect(shreeRow.purchases).toEqual([{ date: "2026-12-02", qty: 100, rate: 35000, amount: 3500000, photos: [] }]);
  });

  it("lists the biggest vendor first", () => {
    expect((build(stock(1, 1), [...log].reverse()) as any).vendors.map((v: any) => v.name)).toEqual(["Shree Traders", "Patil Cement"]);
  });

  it("ignores other materials", () => {
    const other = { name: "Cement", unit: "bags", specs: { grade: "PPC" } };
    const r: any = build([...stock(1, 1), batch({ ...other, ...shree, totalCost: 999, qnt: 1, paymentStatus: "unpaid" })], [...log, bought({ ...other, ...shree, qnt: 1, totalCost: 999 })]);
    expect(r.totals.amount).toBe(5300000);
  });
});

describe("paid is never a made-up 0", () => {
  it("sends paid and due as null for stock saved without payment details", () => {
    const r: any = build([batch({ ...shree, qnt: 100, totalCost: 35000 })], [log[0]]);
    expect(r.vendors[0]).toMatchObject({ amount: 3500000, paid: null, due: null });
    expect(r.totals).toMatchObject({ amount: 3500000, paid: null, due: null });
  });
  it("sends null when the log shows more than the stock (a purchase deleted or removed at 0)", () => {
    const r: any = build([], [log[0]]);
    expect(r.vendors[0]).toMatchObject({ amount: 3500000, paid: null, due: null });
  });
});

describe("a difference between log and stock is shown, not hidden", () => {
  it("adds a 'Vendor not recorded' row for stock the log doesn't show", () => {
    // 100 more bags (₹30,000, ₹10,000 paid) in stock with no log entry
    const extra = batch({ ...shree, _id: "x2", qnt: 100, perUnitCost: 300, totalCost: 30000, paymentStatus: "partial", amountPaid: 10000 });
    const r: any = build([...stock(100, 50), extra], log);
    expect(r.totals).toEqual({ vendors: 3, qty: 250, amount: 8300000, paid: 4800000, due: 3500000 });
    // the vendor's row keeps the amount the log shows; money paid above it goes with the difference
    // (the rows can't say which batch was paid, the totals stay right)
    expect(r.vendors.find((v: any) => v.name === "Shree Traders")).toMatchObject({ amount: 3500000, paid: 3000000, due: 500000 });
    expect(r.vendors.at(-1)).toMatchObject({ name: NOT_RECORDED, notRecorded: true, qty: 100, amount: 3000000, paid: 0, due: 3000000 });
  });
  it("puts purchases with no vendor name in the same row", () => {
    const r: any = build([batch({ qnt: 5, perUnitCost: 400, totalCost: 2000, paymentStatus: "unpaid", amountPaid: 0 })], [bought({ qnt: 5, perUnitCost: 400, totalCost: 2000 })]);
    expect(r.vendors).toHaveLength(1);
    expect(r.vendors[0]).toMatchObject({ name: NOT_RECORDED, notRecorded: true, amount: 200000, paid: 0, due: 200000 });
  });
  it("uses the original bill of stock moved to another site, and skips stock moved in", () => {
    const movedOut = batch({ ...shree, qnt: 40, totalCost: 14000, billAmount: 35000, paymentStatus: "partial", amountPaid: 20000 });
    const movedIn = batch({ ...shree, qnt: 10, totalCost: 3500, billAmount: 0 });
    const r: any = build([movedOut, movedIn], [log[0]]);
    expect(r.totals).toMatchObject({ vendors: 1, qty: 100, amount: 3500000, paid: 2000000, due: 1500000 });
  });
});

describe("pay by, photos and dates", () => {
  it("takes the earliest open promise of the vendor's batches, and the bill photos", () => {
    const b = batch({ ...shree, _id: "b1", qnt: 100, totalCost: 35000, paymentStatus: "partial", amountPaid: 20000 });
    const withPhoto = bought({ ...shree, qnt: 100, totalCost: 35000, billImages: [{ url: "https://x/bill.jpg" }] });
    const r: any = build([b], [withPhoto], { promises: new Map([["b1", "2026-12-30T00:00:00.000Z"]]) });
    expect(r.vendors[0].payBy).toBe("2026-12-30");
    // the stock batches a payment to this vendor goes to (not for the "not recorded" row)
    expect(r.vendors[0].batchIds).toEqual(["b1"]);
    expect(r.vendors[0].purchases[0].photos).toEqual(["https://x/bill.jpg"]);
  });
  it("gives no batch ids for the 'not recorded' row", () => {
    const r: any = build([batch({ qnt: 5, perUnitCost: 400, totalCost: 2000, paymentStatus: "unpaid", amountPaid: 0 })], [bought({ qnt: 5, perUnitCost: 400, totalCost: 2000 })]);
    expect(r.vendors[0].batchIds).toEqual([]);
  });
  it("has no pay-by when nothing is due", () => {
    const b = batch({ ...patil, _id: "b2", qnt: 50, totalCost: 18000, paymentStatus: "full", amountPaid: 18000 });
    const r: any = build([b], [log[1]], { promises: new Map([["b2", "2026-12-30T00:00:00.000Z"]]) });
    expect(r.vendors[0].payBy).toBeNull();
  });
});

describe("staff who may not see amounts", () => {
  it("get names, quantities and dates only", () => {
    const r: any = build(stock(10, 0), log, { view: "names" });
    expect(r.amountsHidden).toBe(true);
    expect(r.totals).toEqual({ vendors: 2, qty: 150 });
    expect(r.vendors[0]).toEqual({ name: "Shree Traders", qty: 100, lastBoughtAt: "2026-12-02", purchases: [{ date: "2026-12-02", qty: 100 }] });
    expect(JSON.stringify({ ...r, amountsHidden: undefined })).not.toMatch(/amount|paid|due|rate|payBy|photos|35000|18000/i);
  });
});
