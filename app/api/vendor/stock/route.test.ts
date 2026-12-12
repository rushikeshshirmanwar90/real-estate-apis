// Stock API (plan step 10): goods in, corrections, stock take and history.
// Real routes, sessions, stock rules and model validation; in-memory storage
// that applies the atomic update pipeline like MongoDB.

/* eslint-disable @typescript-eslint/no-explicit-any -- mocks */
const VENDOR_A_LOGIN = "64b000000000000000000a03";
const VENDOR_B_LOGIN = "64b000000000000000000b03";
const STAFF_LOGIN = "64b000000000000000000001";
const VENDOR_A = "64b000000000000000000fa1";
const VENDOR_B = "64b000000000000000000fb1";

const chain = (value: unknown) => ({ select: () => chain(value), lean: async () => value });

jest.mock("@/lib/db", () => ({ __esModule: true, default: jest.fn(async () => undefined) }));
jest.mock("@/lib/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock("@/lib/utils/transaction-helper", () => ({
  withOptionalTransaction: (op: (s?: unknown) => Promise<unknown>) => op(undefined),
}));
jest.mock("@/lib/models/Xsite/LoginUsers", () => ({
  LoginUser: {
    findById: (id: string) =>
      chain(
        {
          [VENDOR_A_LOGIN]: { _id: VENDOR_A_LOGIN, email: "a@shop.in", userType: "vendor", tokenVersion: 0 },
          [VENDOR_B_LOGIN]: { _id: VENDOR_B_LOGIN, email: "b@shop.in", userType: "vendor", tokenVersion: 0 },
          [STAFF_LOGIN]: { _id: STAFF_LOGIN, email: "staff@a.com", userType: "staff", tokenVersion: 0 },
        }[id] ?? null
      ),
  },
}));
jest.mock("@/lib/models/Xsite/Vendor", () => ({
  Vendor: {
    findOne: ({ email }: any) =>
      chain({ "a@shop.in": { _id: VENDOR_A, status: "active" }, "b@shop.in": { _id: VENDOR_B, status: "active" } }[email as string] ?? null),
  },
}));
jest.mock("@/lib/models/users/Staff", () => ({
  Staff: { findOne: () => chain({ _id: "64b000000000000000000d01", role: "site-engineer", clients: [] }) },
}));

import { Types } from "mongoose";
import { VendorProduct } from "@/lib/models/Xsite/VendorProduct";
import { StockMovement } from "@/lib/models/Xsite/StockMovement";
import { signUserToken } from "@/lib/auth/session";
import { applyStockChange } from "@/lib/services/vendorStockService";
import { installVendorMemory } from "@/test-utils/vendorMemory";
import { POST as adjust } from "./adjust/route";
import { GET as history } from "./movements/route";

let memory: ReturnType<typeof installVendorMemory>;
beforeAll(() => {
  memory = installVendorMemory(VendorProduct, StockMovement);
});

let cement = "";
let removed = "";
beforeEach(async () => {
  process.env.JWT_SECRET = "test-jwt-secret";
  memory.reset();
  const [c, r] = await VendorProduct.create([
    { vendorId: VENDOR_A, masterSku: "CEM-OPC-53-GRADE-CEMENT-50-KG", name: "OPC 53 Grade Cement (50 kg)", category: "Cement", unit: "bags", qtyOnHand: 100, qtyReserved: 30, reorderLevel: 50 },
    { vendorId: VENDOR_A, name: "Old Bricks", category: "Bricks & Blocks", unit: "pieces", qtyOnHand: 5, isActive: false },
  ]);
  cement = String(c._id);
  removed = String(r._id);
});

const token = (login: string) => signUserToken({ _id: login, tokenVersion: 0 });
const post = async (body: unknown, login = VENDOR_A_LOGIN) => {
  const res = await adjust(
    new Request("http://localhost/api/vendor/stock/adjust", {
      method: "POST",
      headers: { authorization: `Bearer ${token(login)}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    }) as unknown as Parameters<typeof adjust>[0]
  );
  return { status: res.status, body: (await res.json()) as any };
};
const getHistory = async (query = "", login = VENDOR_A_LOGIN) => {
  const res = await history(
    new Request(`http://localhost/api/vendor/stock/movements${query}`, { headers: { authorization: `Bearer ${token(login)}` } }) as unknown as Parameters<typeof history>[0]
  );
  return { status: res.status, body: (await res.json()) as any };
};
const product = () => memory.products.get(cement);

describe("POST /api/vendor/stock/adjust", () => {
  it("records goods in: quantity, status and history move together", async () => {
    const { status, body } = await post({ productId: cement, type: "inward", qty: 250, note: "Truck from plant" });
    expect(status).toBe(200);
    expect(body.data.product).toMatchObject({ qtyOnHand: 350, qtyReserved: 30, freeQty: 320, status: "available" });
    expect(body.data.movement).toMatchObject({ type: "inward", label: "Goods in", qty: 250, onHandChange: 250, balanceAfter: 350, reservedAfter: 30, note: "Truck from plant", byUserId: VENDOR_A_LOGIN });
    expect(body.message).toMatch(/250 bags added\. Now 350 bags/);
    expect(memory.movements).toHaveLength(1);
  });

  it("corrects down with a direction or a negative quantity, and the status follows", async () => {
    expect((await post({ productId: cement, type: "adjust", qty: 10, direction: "down", note: "Torn bags" })).body.data.product).toMatchObject({ qtyOnHand: 90, status: "available" });
    const { body } = await post({ productId: cement, type: "adjust", qty: -15 });
    expect(body.data.product).toMatchObject({ qtyOnHand: 75, freeQty: 45, status: "low" });
    expect(body.data.movement).toMatchObject({ type: "adjust", onHandChange: -15 });
  });

  it("never takes stock below what open orders have reserved", async () => {
    const { status, body } = await post({ productId: cement, type: "adjust", qty: 71, direction: "down" });
    expect(status).toBe(409);
    expect(body.message).toMatch(/Only 70 free/);
    expect(product().qtyOnHand).toBe(100);
    expect(memory.movements).toHaveLength(0);
  });

  it("applies a stock take from the counted quantity", async () => {
    const { body } = await post({ productId: cement, type: "adjust", countedQty: 92, note: "Monthly count" });
    expect(body.data.product.qtyOnHand).toBe(92);
    expect(body.data.movement).toMatchObject({ type: "adjust", qty: 8, onHandChange: -8 });
    expect((await post({ productId: cement, type: "adjust", countedQty: 92 })).body).toMatchObject({ field: "countedQty", message: "Stock already shows 92 bags" });
    expect((await post({ productId: cement, type: "adjust", countedQty: 20 })).status).toBe(409); // below the 30 reserved
  });

  it("refuses an old stock-take count if stock changed in between", async () => {
    const result = await applyStockChange({ vendorId: VENDOR_A, productId: cement, type: "adjust", qty: 5, direction: "down", expectOnHand: 120 });
    expect(result).toEqual({ ok: false, status: 409, message: expect.stringMatching(/changed to 100 while you were counting/) });
    expect(product().qtyOnHand).toBe(100);
  });

  it("lets only one of two simultaneous changes through when both don't fit", async () => {
    // 70 free: two corrections of 50 each can't both succeed
    const results = await Promise.all([
      post({ productId: cement, type: "adjust", qty: 50, direction: "down" }),
      post({ productId: cement, type: "adjust", qty: 50, direction: "down" }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(product().qtyOnHand).toBe(50);
    expect(memory.movements).toHaveLength(1);
  });

  it("undoes the stock change if the history entry can't be written", async () => {
    memory.failures.nextMovement = true;
    expect((await post({ productId: cement, type: "inward", qty: 10 })).status).toBe(500);
    expect(product()).toMatchObject({ qtyOnHand: 100, status: "available" });
  });

  it("checks the request", async () => {
    expect((await post({ type: "inward", qty: 1 })).body.field).toBe("productId");
    expect((await post({ productId: cement, type: "dispatch", qty: 1 })).body.field).toBe("type");
    expect((await post({ productId: cement, type: "inward", qty: 0 })).body.field).toBe("qty");
    expect((await post({ productId: cement, type: "inward", qty: -5 })).body.field).toBe("qty");
    expect((await post({ productId: cement, type: "adjust", qty: 5, direction: "sideways" })).body.field).toBe("direction");
    expect((await post({ productId: cement, type: "adjust", countedQty: -1 })).body.field).toBe("countedQty");
  });

  it("only touches the shop's own, active products", async () => {
    expect((await post({ productId: cement, type: "inward", qty: 5 }, VENDOR_B_LOGIN)).status).toBe(404);
    expect((await post({ productId: removed, type: "inward", qty: 5 })).status).toBe(404);
    expect((await post({ productId: new Types.ObjectId().toString(), type: "inward", qty: 5 })).status).toBe(404);
    expect((await post({ productId: cement, type: "inward", qty: 5 }, STAFF_LOGIN)).status).toBe(403);
    expect(product().qtyOnHand).toBe(100);
  });
});

describe("GET /api/vendor/stock/movements", () => {
  beforeEach(async () => {
    await post({ productId: cement, type: "inward", qty: 50 });
    await post({ productId: cement, type: "adjust", qty: 4, direction: "down", note: "Damaged" });
  });

  it("returns a product's history, newest first", async () => {
    const { status, body } = await getHistory(`?productId=${cement}`);
    expect(status).toBe(200);
    expect(body.data.total).toBe(2);
    expect(body.data.movements.map((m: any) => [m.type, m.balanceAfter])).toEqual([["adjust", 146], ["inward", 150]]);
    expect(body.data.movements[0]).toMatchObject({ productName: "OPC 53 Grade Cement (50 kg)", unit: "bags", note: "Damaged", freeAfter: 116 });
  });

  it("filters by type and lists the whole shop", async () => {
    expect((await getHistory("?type=inward")).body.data.movements).toHaveLength(1);
    expect((await getHistory()).body.data.total).toBe(2);
  });

  it("keeps each shop's history to itself", async () => {
    expect((await getHistory(`?productId=${cement}`, VENDOR_B_LOGIN)).status).toBe(404);
    expect((await getHistory("", VENDOR_B_LOGIN)).body.data.total).toBe(0);
  });
});
