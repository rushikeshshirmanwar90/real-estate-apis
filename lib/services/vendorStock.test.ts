/* eslint-disable @typescript-eslint/no-explicit-any -- in-memory Mongo mocks */
// Stock changes with the real vendorStock code and the real update pipelines,
// run by an in-memory collection (lib/testing/memoryMongo). No replica set, so the
// "no transaction" path (undo by hand) is the one exercised.

jest.mock("@/lib/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock("@/lib/utils/transaction-helper", () => ({
  withOptionalTransaction: (op: (s?: unknown) => Promise<unknown>) => op(undefined),
}));
jest.mock("@/lib/models/Xsite/VendorProduct", () => {
  const actual = jest.requireActual("@/lib/models/Xsite/VendorProduct");
  const { memoryCollection } = jest.requireActual("@/lib/testing/memoryMongo");
  const toDoc = (d: any) => {
    const doc = new actual.VendorProduct(d);
    doc.status = actual.computeStatus(doc); // what the pre("validate") hook does on a real save
    const err = doc.validateSync();
    if (err) throw err;
    return JSON.parse(JSON.stringify(doc.toObject()));
  };
  return { ...actual, VendorProduct: memoryCollection({ defaults: toDoc }) };
});
jest.mock("@/lib/models/Xsite/StockMovement", () => {
  const actual = jest.requireActual("@/lib/models/Xsite/StockMovement");
  const { memoryCollection } = jest.requireActual("@/lib/testing/memoryMongo");
  const toDoc = (d: any) => {
    const doc = new actual.StockMovement(d);
    const err = doc.validateSync();
    if (err) throw err;
    return JSON.parse(JSON.stringify(doc.toObject()));
  };
  return { ...actual, StockMovement: memoryCollection({ defaults: toDoc }) };
});

import { VendorProduct } from "@/lib/models/Xsite/VendorProduct";
import { StockMovement } from "@/lib/models/Xsite/StockMovement";
import { evalExpr } from "@/lib/testing/memoryMongo";
import {
  changeOnHand,
  computeStatus,
  createProductWithStock,
  roundQty,
  STATUS_EXPR,
  updateProductDetails,
} from "./vendorStock";

const products = VendorProduct as any;
const movements = StockMovement as any;

const VENDOR = "64b000000000000000000f01";
const OTHER_VENDOR = "64b000000000000000000f02";
const LOGIN = "64b000000000000000000003";

const cement = (overrides: Record<string, unknown> = {}) => {
  const doc = {
    vendorId: VENDOR,
    name: "OPC 53 Grade Cement (50 kg)",
    category: "Cement",
    unit: "bags",
    qtyOnHand: 100,
    qtyReserved: 0,
    reorderLevel: 20,
    isActive: true,
    price: { gstRate: 28, inclGst: false },
    ...overrides,
  };
  return products.insert({ ...doc, status: computeStatus(doc) });
};

const stored = (id: unknown) => products.docs.find((d: any) => String(d._id) === String(id));

beforeEach(() => {
  products.reset();
  movements.reset();
});

describe("computeStatus", () => {
  it("is out when nothing is free to sell", () => {
    expect(computeStatus({ qtyOnHand: 0, qtyReserved: 0, reorderLevel: 10 })).toBe("out");
    expect(computeStatus({ qtyOnHand: 30, qtyReserved: 30, reorderLevel: 0 })).toBe("out");
    expect(computeStatus({})).toBe("out");
  });

  it("is low at or below the reorder level", () => {
    expect(computeStatus({ qtyOnHand: 20, qtyReserved: 0, reorderLevel: 20 })).toBe("low");
    expect(computeStatus({ qtyOnHand: 50, qtyReserved: 45, reorderLevel: 10 })).toBe("low");
  });

  it("is available above the reorder level", () => {
    expect(computeStatus({ qtyOnHand: 21, qtyReserved: 0, reorderLevel: 20 })).toBe("available");
    expect(computeStatus({ qtyOnHand: 0.5, qtyReserved: 0, reorderLevel: 0 })).toBe("available");
  });

  it("matches the pipeline expression MongoDB runs", () => {
    const cases = [
      [0, 0, 0], [0, 0, 5], [5, 5, 0], [5, 0, 5], [6, 0, 5], [100, 90, 10], [100, 89, 10], [0.25, 0, 0],
    ];
    for (const [qtyOnHand, qtyReserved, reorderLevel] of cases) {
      const doc = { qtyOnHand, qtyReserved, reorderLevel };
      expect(evalExpr(STATUS_EXPR, doc)).toBe(computeStatus(doc));
    }
  });
});

describe("roundQty", () => {
  it("keeps 3 decimals and removes float noise", () => {
    expect(roundQty(0.1 + 0.2)).toBe(0.3);
    expect(roundQty(12.34567)).toBe(12.346);
  });
});

describe("changeOnHand", () => {
  it("adds stock, updates status and writes the history row together", async () => {
    const p = cement({ qtyOnHand: 10 }); // low (reorder level 20)
    expect(stored(p._id).status).toBe("low");

    const result = await changeOnHand({ vendorId: VENDOR, productId: p._id, type: "inward", qty: 40, note: "Truck from ACC", byUserId: LOGIN });

    expect(result.ok).toBe(true);
    expect(stored(p._id).qtyOnHand).toBe(50);
    expect(stored(p._id).status).toBe("available");
    expect(movements.docs).toHaveLength(1);
    expect(movements.docs[0]).toMatchObject({ type: "inward", qty: 40, balanceAfter: 50, reservedAfter: 0, note: "Truck from ACC" });
    expect(String(movements.docs[0].byUserId)).toBe(LOGIN);
  });

  it("reduces stock with a negative adjustment and marks it out at zero", async () => {
    const p = cement({ qtyOnHand: 5 });
    const result = await changeOnHand({ vendorId: VENDOR, productId: p._id, type: "adjust", qty: -5, note: "Bags torn" });
    expect(result.ok).toBe(true);
    expect(stored(p._id)).toMatchObject({ qtyOnHand: 0, status: "out" });
    expect(movements.docs[0]).toMatchObject({ type: "adjust", qty: -5, balanceAfter: 0 });
  });

  it("keeps decimals tidy", async () => {
    const p = cement({ unit: "kg", qtyOnHand: 0.1 });
    await changeOnHand({ vendorId: VENDOR, productId: p._id, type: "inward", qty: 0.2 });
    expect(stored(p._id).qtyOnHand).toBe(0.3);
  });

  it("refuses to take stock below what is reserved for orders", async () => {
    const p = cement({ qtyOnHand: 50, qtyReserved: 30 });
    const result = await changeOnHand({ vendorId: VENDOR, productId: p._id, type: "adjust", qty: -21 });
    expect(result).toEqual({ ok: false, reason: "below_reserved", qtyOnHand: 50, qtyReserved: 30 });
    expect(stored(p._id).qtyOnHand).toBe(50);
    expect(movements.docs).toHaveLength(0);

    const exact = await changeOnHand({ vendorId: VENDOR, productId: p._id, type: "adjust", qty: -20 });
    expect(exact.ok).toBe(true);
    expect(stored(p._id)).toMatchObject({ qtyOnHand: 30, status: "out" });
  });

  it("never lets two removals at once both take the last units", async () => {
    const p = cement({ qtyOnHand: 10 });
    const results = await Promise.all([
      changeOnHand({ vendorId: VENDOR, productId: p._id, type: "adjust", qty: -8 }),
      changeOnHand({ vendorId: VENDOR, productId: p._id, type: "adjust", qty: -8 }),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(stored(p._id).qtyOnHand).toBe(2);
    expect(movements.docs).toHaveLength(1);
  });

  it("treats another vendor's or a deleted product as not found", async () => {
    const theirs = cement({ vendorId: OTHER_VENDOR });
    const deleted = cement({ isActive: false });
    expect(await changeOnHand({ vendorId: VENDOR, productId: theirs._id, type: "inward", qty: 5 })).toEqual({ ok: false, reason: "not_found" });
    expect(await changeOnHand({ vendorId: VENDOR, productId: deleted._id, type: "inward", qty: 5 })).toEqual({ ok: false, reason: "not_found" });
    expect(stored(theirs._id).qtyOnHand).toBe(100);
  });

  it("undoes the change if the history row can't be written (no transaction)", async () => {
    const p = cement({ qtyOnHand: 10 });
    movements.failNext.create = new Error("disk full");
    await expect(changeOnHand({ vendorId: VENDOR, productId: p._id, type: "inward", qty: 40 })).rejects.toThrow("disk full");
    expect(stored(p._id)).toMatchObject({ qtyOnHand: 10, status: "low" });
  });

  it("rejects a zero or wrong-signed quantity before touching anything", async () => {
    const p = cement();
    await expect(changeOnHand({ vendorId: VENDOR, productId: p._id, type: "adjust", qty: 0 })).rejects.toThrow();
    await expect(changeOnHand({ vendorId: VENDOR, productId: p._id, type: "inward", qty: -1 })).rejects.toThrow();
    expect(stored(p._id).qtyOnHand).toBe(100);
  });
});

describe("createProductWithStock", () => {
  const details = { name: "TMT Bar Fe 500D 12 mm", category: "Steel", unit: "kg", reorderLevel: 100 };

  it("records opening stock as an inward movement", async () => {
    const product = await createProductWithStock({ vendorId: VENDOR, details, openingQty: 1500, byUserId: LOGIN });
    expect(product).toMatchObject({ qtyOnHand: 1500, qtyReserved: 0, status: "available" });
    expect(movements.docs).toEqual([
      expect.objectContaining({ type: "inward", qty: 1500, balanceAfter: 1500, note: "Opening stock" }),
    ]);
  });

  it("writes no movement when there is no opening stock", async () => {
    const product = await createProductWithStock({ vendorId: VENDOR, details, openingQty: 0 });
    expect(product.status).toBe("out");
    expect(movements.docs).toHaveLength(0);
  });

  it("removes the product again if the history row fails (no transaction)", async () => {
    movements.failNext.create = new Error("disk full");
    await expect(createProductWithStock({ vendorId: VENDOR, details, openingQty: 10 })).rejects.toThrow("disk full");
    expect(products.docs).toHaveLength(0);
  });
});

describe("updateProductDetails", () => {
  it("recomputes status when the reorder level changes", async () => {
    const p = cement({ qtyOnHand: 30, reorderLevel: 20 });
    const updated = await updateProductDetails(VENDOR, p._id, { reorderLevel: 50 });
    expect(updated).toMatchObject({ reorderLevel: 50, status: "low" });
  });

  it("merges price changes and removes cleared fields", async () => {
    const p = cement({ brand: "UltraTech", price: { amount: 38000, gstRate: 28, inclGst: false } });
    const updated: any = await updateProductDetails(VENDOR, p._id, { price: { amount: 39500 }, brand: null });
    expect(updated.price).toMatchObject({ amount: 39500, gstRate: 28, inclGst: false });
    expect(updated.brand).toBeUndefined();
  });

  it("stores text that looks like an operator as plain text", async () => {
    const p = cement();
    const updated: any = await updateProductDetails(VENDOR, p._id, { grade: "$qtyOnHand" });
    expect(updated.grade).toBe("$qtyOnHand");
  });

  it("never changes quantities, and ignores other vendors' products", async () => {
    const p = cement({ qtyOnHand: 10 });
    const updated: any = await updateProductDetails(VENDOR, p._id, { qtyOnHand: 999, status: "available" });
    expect(updated).toMatchObject({ qtyOnHand: 10, status: "low" });
    expect(await updateProductDetails(OTHER_VENDOR, p._id, { name: "Mine now" })).toBeNull();
  });
});
