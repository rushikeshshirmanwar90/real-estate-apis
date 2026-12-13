/* eslint-disable @typescript-eslint/no-explicit-any -- in-memory Mongo mocks */
// Orders and order numbers (plan step 15): the model's rules, status moves,
// money, and unique readable numbers. Counter and Vendor are in memory.

jest.mock("@/lib/models/Xsite/Counter", () => {
  const actual = jest.requireActual("@/lib/models/Xsite/Counter");
  const { memoryCollection } = jest.requireActual("@/lib/testing/memoryMongo");
  const Counter = memoryCollection();
  // nextSequence is the real one, running on the in-memory collection
  const nextSequence = async (name: string) => {
    const doc = await Counter.findOneAndUpdate({ _id: name }, { $inc: { seq: 1 } }, { upsert: true, new: true });
    return doc.seq;
  };
  void actual;
  return { Counter, nextSequence };
});
jest.mock("@/lib/models/Xsite/Vendor", () => {
  const { memoryCollection } = jest.requireActual("@/lib/testing/memoryMongo");
  return { Vendor: memoryCollection() };
});

import { Types } from "mongoose";
import { Counter } from "@/lib/models/Xsite/Counter";
import { Vendor } from "@/lib/models/Xsite/Vendor";
import { ensureVendorCode, formatOrderNo, nextOrderNo } from "@/lib/services/orderNumbers";
import { belowMinimumBy, computeOrderTotals, lineMoney } from "@/lib/services/orderTotals";
import { canMoveOrder, MaterialOrder, ORDER_STATUSES, ORDER_TRANSITIONS } from "./MaterialOrder";

const vendors = Vendor as any;
const counters = Counter as any;

const SHOP = "64b000000000000000000f01";
const SHOP_2 = "64b000000000000000000f02";

const validOrder = (over: Record<string, unknown> = {}) => ({
  orderNo: "VND-0001-000001",
  clientId: new Types.ObjectId(),
  projectId: new Types.ObjectId(),
  vendorId: new Types.ObjectId(SHOP),
  placedBy: new Types.ObjectId(),
  items: [
    {
      productId: new Types.ObjectId(),
      name: "UltraTech OPC 53 Cement",
      unit: "bags",
      specs: { grade: "OPC 53" },
      qty: 100,
      priceAtOrder: 38000,
      gstRate: 28,
    },
  ],
  deliveryAddress: { line: "Plot 12, Shivaji Nagar", city: "Nanded", state: "Maharashtra", pincode: "431601" },
  totals: { subtotal: 3800000, gst: 1064000, delivery: 15000, grand: 4879000 },
  timeline: [{ status: "placed", byType: "builder" }],
  ...over,
});

const errorsOf = (doc: Record<string, unknown>) => Object.keys(new MaterialOrder(doc).validateSync()?.errors ?? {});

describe("MaterialOrder model", () => {
  it("accepts a complete order with sensible defaults", () => {
    const order = new MaterialOrder(validOrder());
    expect(order.validateSync()).toBeUndefined();
    expect(order.status).toBe("placed");
    expect(order.fulfilment).toBe("delivery");
    expect(order.payment.status).toBe("unpaid");
    expect(order.payment.amountPaid).toBe(0);
    expect(order.items[0].qtyDelivered).toBe(0);
  });

  it("refuses totals that don't add up, and paying more than the total", () => {
    expect(errorsOf(validOrder({ totals: { subtotal: 100, gst: 18, delivery: 0, grand: 120 } }))).toContain("totals.grand");
    expect(errorsOf(validOrder({ payment: { amountPaid: 9999999 } }))).toContain("payment.amountPaid");
  });

  it("refuses fractions of paise, empty orders and bad numbers", () => {
    expect(errorsOf(validOrder({ totals: { subtotal: 10.5, gst: 0, delivery: 0, grand: 10.5 } }))).toContain("totals.subtotal");
    expect(errorsOf(validOrder({ items: [] }))).toContain("items");
    expect(errorsOf(validOrder({ orderNo: "1234" }))).toContain("orderNo");
    const bad = validOrder();
    (bad.items as any[])[0] = { ...(bad.items as any[])[0], qty: 0, unit: "barrels", priceAtOrder: -1 };
    expect(errorsOf(bad)).toEqual(expect.arrayContaining(["items.0.qty", "items.0.unit", "items.0.priceAtOrder"]));
  });

  it("checks the delivery address and dispatch details", () => {
    expect(errorsOf(validOrder({ deliveryAddress: { line: "Site", city: "Nanded", state: "MH", pincode: "12" } }))).toContain("deliveryAddress.pincode");
    expect(errorsOf(validOrder({ deliveryAddress: { city: "Nanded", state: "MH" } }))).toContain("deliveryAddress.line");
    expect(errorsOf(validOrder({ dispatchInfo: { driverPhone: "12345" } }))).toContain("dispatchInfo.driverPhone");
    const ok = new MaterialOrder(validOrder({ dispatchInfo: { vehicleNo: "mh 26 ab 1234", driverName: "Raju", driverPhone: "9876543210" } }));
    expect(ok.validateSync()).toBeUndefined();
    expect(ok.dispatchInfo?.vehicleNo).toBe("MH 26 AB 1234");
  });

  it("has the indexes the order lists need, and unique order numbers", () => {
    const indexes = MaterialOrder.schema.indexes().map(([fields, opts]) => [fields, !!opts?.unique]);
    expect(indexes).toEqual(
      expect.arrayContaining([
        [{ orderNo: 1 }, true],
        [{ clientId: 1, status: 1, createdAt: -1 }, false],
        [{ vendorId: 1, status: 1, createdAt: -1 }, false],
        [{ projectId: 1, createdAt: -1 }, false],
      ])
    );
  });
});

describe("status moves", () => {
  it("follows the order's life", () => {
    expect(canMoveOrder("placed", "accepted")).toBe(true);
    expect(canMoveOrder("accepted", "dispatched")).toBe(true); // packing is optional
    expect(canMoveOrder("dispatched", "received")).toBe(true); // builder confirms before the vendor marks it delivered
    expect(canMoveOrder("partially_received", "dispatched")).toBe(true); // the rest is sent
  });

  it("refuses moves out of order and moves from finished orders", () => {
    expect(canMoveOrder("placed", "dispatched")).toBe(false);
    expect(canMoveOrder("dispatched", "cancelled")).toBe(false);
    expect(canMoveOrder("accepted", "rejected")).toBe(false);
    for (const done of ["rejected", "received", "cancelled"] as const) expect(ORDER_TRANSITIONS[done]).toEqual([]);
  });

  it("only moves to known statuses", () => {
    for (const next of Object.values(ORDER_TRANSITIONS).flat()) expect(ORDER_STATUSES).toContain(next);
  });
});

describe("order money", () => {
  it("adds GST on top of a price before GST", () => {
    expect(lineMoney({ qty: 100, price: { amount: 38000, gstRate: 28, inclGst: false } })).toEqual({
      priceAtOrder: 38000,
      gstRate: 28,
      lineSubtotal: 3800000,
      lineGst: 1064000,
    });
  });

  it("keeps the shown total for a price that includes GST", () => {
    // ₹450 a bag including 28% GST, 7 bags: the builder pays exactly ₹3,150
    const line = lineMoney({ qty: 7, price: { amount: 45000, gstRate: 28, inclGst: true } });
    expect(line.lineSubtotal + line.lineGst).toBe(315000);
    expect(line.lineSubtotal).toBe(246094);
    expect(line.priceAtOrder).toBe(35156);
  });

  it("rounds part quantities to whole paise", () => {
    const line = lineMoney({ qty: 2.375, price: { amount: 6550, gstRate: 18, inclGst: false } });
    expect(Number.isInteger(line.lineSubtotal) && Number.isInteger(line.lineGst)).toBe(true);
    expect(line.lineSubtotal).toBe(15556);
  });

  it("totals the lines and adds delivery", () => {
    const { totals, lines } = computeOrderTotals(
      [
        { qty: 100, price: { amount: 38000, gstRate: 28, inclGst: false } },
        { qty: 2, price: { amount: 590000, gstRate: 18, inclGst: true } },
      ],
      15000
    );
    expect(lines).toHaveLength(2);
    expect(totals.subtotal).toBe(3800000 + 1000000);
    expect(totals.gst).toBe(1064000 + 180000);
    expect(totals.grand).toBe(totals.subtotal + totals.gst + 15000);
    // and the model accepts what it computes
    expect(errorsOf(validOrder({ totals }))).toEqual([]);
  });

  it("checks the minimum order on goods including GST, before delivery", () => {
    expect(belowMinimumBy({ subtotal: 400000, gst: 72000 }, 500000)).toBe(28000);
    expect(belowMinimumBy({ subtotal: 500000, gst: 0 }, 500000)).toBe(0);
    expect(belowMinimumBy({ subtotal: 100, gst: 0 }, 0)).toBe(0);
  });
});

describe("order numbers", () => {
  beforeEach(() => {
    vendors.reset();
    counters.reset();
    vendors.insert({ _id: SHOP, shopName: "Shree Cement Traders" });
    vendors.insert({ _id: SHOP_2, shopName: "Steel House" });
  });

  it("formats readable numbers", () => {
    expect(formatOrderNo(42, 17)).toBe("VND-0042-000017");
    expect(formatOrderNo(12345, 1234567)).toBe("VND-12345-1234567");
  });

  it("gives each vendor its own code once, and its own count from 1", async () => {
    expect(await nextOrderNo(SHOP)).toBe("VND-0001-000001");
    expect(await nextOrderNo(SHOP)).toBe("VND-0001-000002");
    expect(await nextOrderNo(SHOP_2)).toBe("VND-0002-000001");
    expect(await nextOrderNo(SHOP)).toBe("VND-0001-000003");
    expect(vendors.docs.map((v: any) => v.code)).toEqual([1, 2]);
  });

  it("never hands out the same number twice when orders arrive together", async () => {
    const numbers = await Promise.all(Array.from({ length: 50 }, (_, i) => nextOrderNo(i % 2 ? SHOP : SHOP_2)));
    expect(new Set(numbers).size).toBe(50);
    // both racing for a first code still end with one code per shop
    const codes = new Set(vendors.docs.map((v: any) => v.code));
    expect(codes.size).toBe(2);
    for (const n of numbers) expect(n).toMatch(/^VND-000[12]-0000\d\d$/);
  });

  it("keeps an existing code", async () => {
    vendors.docs[0].code = 77;
    expect(await ensureVendorCode(SHOP)).toBe(77);
    expect(await nextOrderNo(SHOP)).toBe("VND-0077-000001");
  });

  it("fails for a vendor that doesn't exist", async () => {
    await expect(nextOrderNo("64b000000000000000000fff")).rejects.toThrow("not found");
  });
});
