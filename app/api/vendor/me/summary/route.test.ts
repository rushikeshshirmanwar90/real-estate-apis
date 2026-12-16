/* eslint-disable @typescript-eslint/no-explicit-any -- in-memory Mongo mocks */
// GET /api/vendor/me/summary (plan step 13) with the real session checks; products in memory.

const mockLogins: Record<string, any> = {};
const mockVendors: Record<string, any> = {};

jest.mock("@/lib/db", () => ({ __esModule: true, default: jest.fn(async () => undefined) }));
jest.mock("@/lib/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock("@/lib/models/Xsite/LoginUsers", () => {
  const q = (v: unknown) => {
    const r: any = { select: () => r, lean: async () => (v ? JSON.parse(JSON.stringify(v)) : null) };
    return r;
  };
  return { LoginUser: { findById: (id: string) => q(mockLogins[id] ?? null) } };
});
jest.mock("@/lib/models/Xsite/Vendor", () => {
  const q = (v: unknown) => {
    const r: any = { select: () => r, lean: async () => (v ? JSON.parse(JSON.stringify(v)) : null) };
    return r;
  };
  return {
    Vendor: {
      findOne: ({ email }: any) => q(Object.values(mockVendors).find((v: any) => v.email === email) ?? null),
      find: () => q([]),
    },
  };
});
jest.mock("@/lib/models/Xsite/MaterialOrder", () => {
  const actual = jest.requireActual("@/lib/models/Xsite/MaterialOrder");
  const { memoryCollection } = jest.requireActual("@/lib/testing/memoryMongo");
  return { ...actual, MaterialOrder: memoryCollection() };
});
jest.mock("@/lib/models/Xsite/VendorLink", () => {
  const { memoryCollection } = jest.requireActual("@/lib/testing/memoryMongo");
  return { VendorLink: memoryCollection() };
});
jest.mock("@/lib/models/super-admin/Client", () => {
  const { memoryCollection } = jest.requireActual("@/lib/testing/memoryMongo");
  return { Client: memoryCollection() };
});
jest.mock("@/lib/models/Project", () => {
  const { memoryCollection } = jest.requireActual("@/lib/testing/memoryMongo");
  return { Projects: memoryCollection() };
});
jest.mock("@/lib/models/users/Admin", () => {
  const q = (v: unknown) => {
    const r: any = { select: () => r, lean: async () => v };
    return r;
  };
  return { Admin: { findOne: () => q({ _id: "64b000000000000000000a11", clientId: "64b000000000000000000a01" }) } };
});
jest.mock("@/lib/models/Xsite/VendorProduct", () => {
  const actual = jest.requireActual("@/lib/models/Xsite/VendorProduct");
  const { memoryCollection } = jest.requireActual("@/lib/testing/memoryMongo");
  return { ...actual, VendorProduct: memoryCollection() };
});

import { NextRequest } from "next/server";
import { signUserToken } from "@/lib/auth/session";
import { MaterialOrder } from "@/lib/models/Xsite/MaterialOrder";
import { Client } from "@/lib/models/super-admin/Client";
import { computeStatus, VendorProduct } from "@/lib/models/Xsite/VendorProduct";
import { GET } from "./route";

const products = VendorProduct as any;
const VENDOR = "64b000000000000000000f01";
const OTHER = "64b000000000000000000f02";
const LOGIN = "64b000000000000000000003";
const ADMIN_LOGIN = "64b000000000000000000006";

const add = (name: string, qtyOnHand: number, extra: Record<string, unknown> = {}) => {
  const doc = { vendorId: VENDOR, name, category: "Cement", unit: "bags", qtyOnHand, qtyReserved: 0, reorderLevel: 10, isActive: true, price: { amount: 38000 }, ...extra };
  return products.insert({ ...doc, status: computeStatus(doc), updatedAt: new Date().toISOString() });
};

const get = async (login = LOGIN) => {
  const res = await GET(new NextRequest("http://localhost/api/vendor/me/summary", { headers: { authorization: `Bearer ${signUserToken({ _id: login, tokenVersion: 0 })}` } }));
  return { status: res.status, body: (await res.json()) as any };
};

beforeEach(() => {
  process.env.JWT_SECRET = "test-jwt-secret";
  products.reset();
  mockLogins[LOGIN] = { _id: LOGIN, email: "a@shop.in", userType: "vendor", tokenVersion: 0 };
  mockLogins[ADMIN_LOGIN] = { _id: ADMIN_LOGIN, email: "admin@b.in", userType: "admin", tokenVersion: 0 };
  mockVendors[VENDOR] = { _id: VENDOR, email: "a@shop.in", status: "active" };
});

it("counts stock by status and lists what is out or low, out first", async () => {
  add("OPC 53", 100);
  add("PPC", 5); // low
  add("White cement", 0); // out
  add("Old item", 0, { isActive: false }); // deleted: not counted
  add("No price", 50, { price: {} });
  add("Theirs", 0, { vendorId: OTHER });

  const { status, body } = await get();
  expect(status).toBe(200);
  expect(body.data.stock).toEqual({ products: 4, available: 2, low: 1, out: 1, unpriced: 1 });
  expect(body.data.lowStockItems.map((p: any) => [p.name, p.status])).toEqual([["White cement", "out"], ["PPC", "low"]]);
  expect(body.data.orders).toEqual({ new: 0, toDispatch: 0, monthSales: 0, recent: [] });
  expect(body.data.ordersEnabled).toBe(true);
  expect(body.data.requests).toBe(0);
});

it("counts orders: new, to dispatch, this month's sales, newest first (step 18)", async () => {
  const orders = MaterialOrder as any;
  orders.reset();
  (Client as any).reset();
  (Client as any).insert({ _id: "64b000000000000000000a01", name: "Patil Constructions", phoneNumber: "9000000001" });
  const lastMonth = new Date();
  lastMonth.setMonth(lastMonth.getMonth() - 1, 15);
  let n = 0;
  const order = (status: string, grand: number, createdAt = new Date(Date.now() - 1000 * ++n), vendorId = VENDOR) =>
    orders.insert({
      orderNo: `VND-0001-00000${n}`,
      vendorId,
      clientId: "64b000000000000000000a01",
      projectId: "64b000000000000000000b01",
      status,
      items: [],
      timeline: [],
      totals: { subtotal: grand, gst: 0, delivery: 0, grand },
      createdAt,
    });
  order("placed", 100000);
  order("placed", 50000);
  order("accepted", 20000);
  order("packed", 10000);
  order("received", 5000);
  order("cancelled", 999999);
  order("requested", 777777); // a staff request: not the shop's yet
  order("received", 300000, lastMonth);
  order("placed", 1, new Date(), OTHER);

  const { body } = await get();
  expect(body.data.orders).toMatchObject({ new: 2, toDispatch: 2, monthSales: 185000 });
  expect(body.data.orders.recent.map((o: any) => o.status)).toEqual(["placed", "placed", "accepted", "packed", "received"]);
  expect(body.data.orders.recent[0].builder.name).toBe("Patil Constructions");
});

it("works for a shop with nothing yet", async () => {
  const { body } = await get();
  expect(body.data.stock).toEqual({ products: 0, available: 0, low: 0, out: 0, unpriced: 0 });
  expect(body.data.lowStockItems).toEqual([]);
});

it("is for vendors only", async () => {
  expect((await get(ADMIN_LOGIN)).status).toBe(403);
});
