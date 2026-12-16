/* eslint-disable @typescript-eslint/no-explicit-any -- in-memory Mongo mocks */
// Material orders end to end (plan steps 17-20, 24, 25): placing (stock reserved,
// all or nothing, races), vendor actions and their stock effects, out-of-order
// moves, cancelling, receiving into project stock, staff requests and approval,
// access between companies and between shops, reviews and reports.
// Routes and session checks are real; collections are in memory; the existing
// Add Stock handler (POST /api/material) is replaced by a recorder.

const mockLogins: Record<string, any> = {};
const mockAddStockBodies: any[] = [];
const mockMaterialPayments: any[] = [];
let mockBatchSeq = 0;

jest.mock("@/lib/redis", () => ({ client: null, safeRedisOperation: async (_op: unknown, fallback: unknown) => fallback }));
jest.mock("@/lib/db", () => ({ __esModule: true, default: jest.fn(async () => undefined) }));
jest.mock("@/lib/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock("@/lib/services/pushNotificationService", () => ({
  PushNotificationService: {
    sendToUsers: jest.fn(async () => ({ success: true, messagesSent: 1, errors: [] })),
    sendToClientAdmins: jest.fn(async () => ({ success: true, messagesSent: 1, errors: [] })),
  },
}));
jest.mock("@/app/api/(Xsite)/material/route", () => ({
  POST: jest.fn(async (req: Request) => {
    const items = await req.json();
    mockAddStockBodies.push(items);
    return new Response(
      JSON.stringify({
        success: true,
        results: items.map(() => ({ success: true, material: { _id: `64b00000000000000000b${String(++mockBatchSeq).padStart(3, "0")}` } })),
        activityIds: ["64b0000000000000000ac001"],
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }),
}));
jest.mock("@/app/api/(Xsite)/material/payment/route", () => ({
  POST: jest.fn(async (req: Request) => {
    mockMaterialPayments.push({ auth: req.headers.get("authorization"), body: await req.json() });
    return new Response(JSON.stringify({ success: true }), { status: 200, headers: { "content-type": "application/json" } });
  }),
}));
jest.mock("@/lib/models/Xsite/LoginUsers", () => {
  const q = (v: unknown) => {
    const r: any = { select: () => r, lean: async () => (v ? JSON.parse(JSON.stringify(v)) : null) };
    return r;
  };
  return { LoginUser: { findById: (id: string) => q(mockLogins[id] ?? null) } };
});
const memory = (path: string, name: string, opts?: () => any) =>
  jest.mock(path, () => {
    const { memoryCollection } = jest.requireActual("@/lib/testing/memoryMongo");
    return { [name]: memoryCollection(opts?.()) };
  });
memory("@/lib/models/users/Admin", "Admin");
memory("@/lib/models/users/Staff", "Staff");
memory("@/lib/models/super-admin/Client", "Client");
memory("@/lib/models/Project", "Projects");
memory("@/lib/models/Xsite/Vendor", "Vendor");
memory("@/lib/models/Xsite/StockMovement", "StockMovement");
memory("@/lib/models/Xsite/Activity", "Activity");
memory("@/lib/models/Xsite/VendorInvite", "VendorInvite");
jest.mock("@/lib/models/Xsite/VendorLink", () => {
  const { memoryCollection } = jest.requireActual("@/lib/testing/memoryMongo");
  return { VendorLink: memoryCollection({ uniqueBy: (d: any) => `${d.vendorId}|${d.clientId}` }) };
});
jest.mock("@/lib/models/Xsite/VendorReview", () => {
  const { memoryCollection } = jest.requireActual("@/lib/testing/memoryMongo");
  return { VendorReview: memoryCollection({ uniqueBy: (d: any) => String(d.orderId) }) };
});
jest.mock("@/lib/models/Xsite/VendorReport", () => {
  const { memoryCollection } = jest.requireActual("@/lib/testing/memoryMongo");
  return { VendorReport: memoryCollection({ uniqueBy: (d: any) => `${d.vendorId}|${d.clientId}` }) };
});
jest.mock("@/lib/models/Xsite/VendorProduct", () => {
  const actual = jest.requireActual("@/lib/models/Xsite/VendorProduct");
  const { memoryCollection } = jest.requireActual("@/lib/testing/memoryMongo");
  return { ...actual, VendorProduct: memoryCollection() };
});
jest.mock("@/lib/models/Xsite/MaterialOrder", () => {
  const actual = jest.requireActual("@/lib/models/Xsite/MaterialOrder");
  const { memoryCollection } = jest.requireActual("@/lib/testing/memoryMongo");
  // Real defaults and validation, so the model's rules are tested too
  const toDoc = (d: any) => {
    const doc = new actual.MaterialOrder(d);
    const err = doc.validateSync();
    if (err) throw err;
    const o = JSON.parse(JSON.stringify(doc.toObject({ flattenMaps: true })));
    o.createdAt ??= new Date().toISOString();
    return o;
  };
  return { ...actual, MaterialOrder: memoryCollection({ defaults: toDoc }) };
});
jest.mock("@/lib/models/Xsite/Counter", () => {
  const { memoryCollection } = jest.requireActual("@/lib/testing/memoryMongo");
  const Counter = memoryCollection();
  const nextSequence = async (name: string) => (await Counter.findOneAndUpdate({ _id: name }, { $inc: { seq: 1 } }, { upsert: true, new: true })).seq;
  return { Counter, nextSequence };
});

import { NextRequest } from "next/server";
import { signUserToken } from "@/lib/auth/session";
import { POST as addStockRoute } from "@/app/api/(Xsite)/material/route";
import { Admin } from "@/lib/models/users/Admin";
import { Staff } from "@/lib/models/users/Staff";
import { Client } from "@/lib/models/super-admin/Client";
import { Projects } from "@/lib/models/Project";
import { Activity } from "@/lib/models/Xsite/Activity";
import { Counter } from "@/lib/models/Xsite/Counter";
import { MaterialOrder } from "@/lib/models/Xsite/MaterialOrder";
import { StockMovement } from "@/lib/models/Xsite/StockMovement";
import { Vendor } from "@/lib/models/Xsite/Vendor";
import { VendorLink } from "@/lib/models/Xsite/VendorLink";
import { computeStatus, VendorProduct } from "@/lib/models/Xsite/VendorProduct";
import { VendorReport } from "@/lib/models/Xsite/VendorReport";
import { VendorReview } from "@/lib/models/Xsite/VendorReview";
import { PushNotificationService } from "@/lib/services/pushNotificationService";
import { resetMemoryRateLimits } from "@/lib/utils/rateLimit";
import * as ordersRoute from "@/app/api/orders/route";
import * as orderRoute from "@/app/api/orders/[id]/route";
import * as cancelRoute from "@/app/api/orders/[id]/cancel/route";
import * as approveRoute from "@/app/api/orders/[id]/approve/route";
import * as receiveRoute from "@/app/api/orders/[id]/receive/route";
import * as vendorOrdersRoute from "@/app/api/vendor/orders/route";
import * as vendorOrderRoute from "@/app/api/vendor/orders/[id]/route";
import * as actionRoute from "@/app/api/vendor/orders/[id]/action/route";
import * as reviewsRoute from "@/app/api/vendor/reviews/route";
import * as reportRoute from "@/app/api/vendor/report/route";
import * as vendorsSearch from "@/app/api/marketplace/vendors/route";
import * as suppliersRoute from "@/app/api/suppliers/route";
import * as supplierRoute from "@/app/api/suppliers/[vendorId]/route";
import * as supplierPaymentsRoute from "@/app/api/suppliers/[vendorId]/payments/route";
import * as customersRoute from "@/app/api/vendor/links/route";
import { allocatePayment, orderMoney, syncOrderPaymentsFromSite } from "./vendorPayments";
import * as vendorCustomerRoute from "@/app/api/vendor/customers/[clientId]/route";
import { messagesFor } from "./orderNotifications";
import { splitAmount, unitPriceWithGst } from "./orderReceive";
import { clearVendorReports } from "./vendorTrust";
import { lowStockMessage } from "./vendorLowStock";

const db = {
  admins: Admin as any,
  staff: Staff as any,
  clients: Client as any,
  projects: Projects as any,
  counters: Counter as any,
  activities: Activity as any,
  orders: MaterialOrder as any,
  movements: StockMovement as any,
  vendors: Vendor as any,
  links: VendorLink as any,
  products: VendorProduct as any,
  reports: VendorReport as any,
  reviews: VendorReview as any,
};

const COMPANY = "64b000000000000000000a01";
const OTHER_COMPANY = "64b000000000000000000a02";
const PROJECT = "64b000000000000000000b01";
const OTHER_PROJECT = "64b000000000000000000b02";
const SHOP = "64b000000000000000000f01";
const SHOP_2 = "64b000000000000000000f02";
const FAR_SHOP = "64b000000000000000000f03";

const OWNER = "64b000000000000000000001"; // company owner (admin login)
const ENGINEER = "64b000000000000000000002"; // staff, no placeOrders
const BUYER = "64b000000000000000000003"; // staff with placeOrders + addMaterial
const SHOP_LOGIN = "64b000000000000000000004";
const SHOP_2_LOGIN = "64b000000000000000000005";
const OTHER_OWNER = "64b000000000000000000006";
const ENGINEER_STAFF_ID = "64b000000000000000000d01";
const BUYER_STAFF_ID = "64b000000000000000000d02";

const SITE = { lng: 77.321, lat: 19.1383 };
const at = (kmNorth: number) => ({ type: "Point", coordinates: [SITE.lng, SITE.lat + kmNorth * 0.008993] });

const CEMENT = "64b0000000000000000c0001";
const STEEL = "64b0000000000000000c0002";
const SAND = "64b0000000000000000c0003";
const UNPRICED = "64b0000000000000000c0004";

const req = (method: string, path: string, login: string, body?: unknown) =>
  new NextRequest(`http://localhost${path}`, {
    method,
    headers: {
      authorization: `Bearer ${signUserToken({ _id: login, tokenVersion: 0 })}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const json = async (res: Response) => ({ status: res.status, body: (await res.json()) as any });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

const place = (body: Record<string, unknown>, login = OWNER) =>
  ordersRoute.POST(req("POST", "/api/orders", login, { projectId: PROJECT, vendorId: SHOP, ...body })).then(json);
const act = (id: string, body: Record<string, unknown>, login = SHOP_LOGIN) =>
  actionRoute.POST(req("POST", `/api/vendor/orders/${id}/action`, login, body), ctx(id)).then(json);
const cancel = (id: string, reason: string, login = OWNER) => cancelRoute.POST(req("POST", `/api/orders/${id}/cancel`, login, { reason }), ctx(id)).then(json);
const receive = (id: string, body: Record<string, unknown>, login = OWNER) =>
  receiveRoute.POST(req("POST", `/api/orders/${id}/receive`, login, body), ctx(id)).then(json);
const product = (id: string) => db.products.docs.find((p: any) => p._id === id);
const orderDoc = (id: string) => db.orders.docs.find((o: any) => String(o._id) === id);

const addProduct = (id: string, over: Record<string, unknown>) => {
  const doc: any = {
    _id: id,
    vendorId: SHOP,
    masterSku: null,
    name: "Item",
    category: "Cement",
    unit: "bags",
    specs: {},
    images: [],
    searchTokens: [],
    price: { amount: 38000, gstRate: 28, inclGst: false },
    qtyOnHand: 100,
    qtyReserved: 0,
    reorderLevel: 10,
    isActive: true,
    ...over,
  };
  doc.status = computeStatus(doc);
  db.products.insert(doc);
};

/** Places an order and moves it along: "placed" | "accepted" | "dispatched" | "delivered" */
async function orderAt(stage: "placed" | "accepted" | "dispatched" | "delivered", items = [{ productId: CEMENT, qty: 10 }]) {
  const { body } = await place({ items });
  const id = body.data.order._id;
  if (stage === "placed") return id;
  await act(id, { action: "accept" });
  if (stage === "accepted") return id;
  await act(id, { action: "dispatch", driverPhone: "9876543210", driverName: "Raju", vehicleNo: "mh26ab1234" });
  if (stage === "dispatched") return id;
  await act(id, { action: "deliver" });
  return id;
}

beforeEach(() => {
  process.env.JWT_SECRET = "test-jwt-secret";
  Object.values(db).forEach((c) => c.reset());
  resetMemoryRateLimits();
  (addStockRoute as jest.Mock).mockClear();
  mockAddStockBodies.length = 0;
  mockMaterialPayments.length = 0;
  mockBatchSeq = 0;
  (PushNotificationService.sendToUsers as jest.Mock).mockClear();
  (PushNotificationService.sendToClientAdmins as jest.Mock).mockClear();

  Object.assign(mockLogins, {
    [OWNER]: { _id: OWNER, email: "owner@build.in", userType: "admin", tokenVersion: 0 },
    [ENGINEER]: { _id: ENGINEER, email: "site@build.in", userType: "staff", tokenVersion: 0 },
    [BUYER]: { _id: BUYER, email: "buyer@build.in", userType: "staff", tokenVersion: 0 },
    [SHOP_LOGIN]: { _id: SHOP_LOGIN, email: "shop@v.in", userType: "vendor", tokenVersion: 0 },
    [SHOP_2_LOGIN]: { _id: SHOP_2_LOGIN, email: "steel@v.in", userType: "vendor", tokenVersion: 0 },
    [OTHER_OWNER]: { _id: OTHER_OWNER, email: "owner@other.in", userType: "admin", tokenVersion: 0 },
  });
  db.admins.insert({ _id: "64b000000000000000000a11", email: "owner@build.in", clientId: COMPANY });
  db.admins.insert({ _id: "64b000000000000000000a12", email: "owner@other.in", clientId: OTHER_COMPANY });
  db.staff.insert({ _id: ENGINEER_STAFF_ID, email: "site@build.in", firstName: "Ravi", lastName: "Patil", role: "site-engineer", clients: [{ clientId: COMPANY }], permissions: ["addMaterial"] });
  db.staff.insert({ _id: BUYER_STAFF_ID, email: "buyer@build.in", firstName: "Asha", lastName: "K", role: "manager", clients: [{ clientId: COMPANY }], permissions: ["placeOrders"] });

  db.clients.insert({ _id: COMPANY, name: "Patil Constructions", phoneNumber: "9000000001" });
  db.clients.insert({ _id: OTHER_COMPANY, name: "Other Builders", phoneNumber: "9000000002" });
  db.projects.insert({
    _id: PROJECT,
    name: "Shivai Heights",
    clientId: COMPANY,
    address: "Plot 12, Shivaji Nagar",
    city: "Nanded",
    state: "Maharashtra",
    latitude: SITE.lat,
    longitude: SITE.lng,
    siteEngineer: { name: "Ravi", phoneNumber: "9822000000" },
  });
  db.projects.insert({ _id: OTHER_PROJECT, name: "Other Site", clientId: OTHER_COMPANY, address: "X", city: "Nanded", latitude: SITE.lat, longitude: SITE.lng });

  const shop = (id: string, email: string, name: string, km: number, over: Record<string, unknown> = {}) =>
    db.vendors.insert({ _id: id, email, shopName: name, phone: "9876500000", status: "active", location: at(km), deliveryRadiusKm: 25, address: { city: "Nanded" }, minOrderValue: 0, deliveryCharge: 0, ratingAvg: 0, ratingCount: 0, reportCount: 0, gstin: "27AAAAA0000A1Z5", ...over });
  shop(SHOP, "shop@v.in", "Shree Cement Traders", 3, { deliveryCharge: 15000, upiId: "shree@okhdfcbank" });
  shop(SHOP_2, "steel@v.in", "Steel House", 2);
  shop(FAR_SHOP, "far@v.in", "Far Away Depot", 60);
  // The company may only order from shops that accepted its request
  db.links.insert({ vendorId: SHOP, clientId: COMPANY, status: "connected", source: "request" });

  addProduct(CEMENT, { name: "UltraTech OPC 53", masterSku: "CEM-OPC53", qtyOnHand: 100 });
  addProduct(STEEL, { name: "TMT 12 mm", category: "Steel", unit: "kg", price: { amount: 6500, gstRate: 18, inclGst: false }, qtyOnHand: 1000 });
  addProduct(SAND, { name: "River sand", category: "Sand", unit: "brass", price: { amount: 590000, gstRate: 5, inclGst: true }, qtyOnHand: 5 });
  addProduct(UNPRICED, { name: "Mystery", price: { amount: null, gstRate: 18, inclGst: false } });
});

// ─── Placing (step 17) ─────────────────────────────────────────────────────

describe("placing an order", () => {
  it("reserves stock, prices from the shop, adds delivery, numbers it and tells the shop", async () => {
    const { status, body } = await place({ items: [{ productId: CEMENT, qty: 10, priceAtOrder: 1 }, { productId: STEEL, qty: 200 }], note: "Morning please" });
    expect(status).toBe(201);
    const order = body.data.order;
    expect(order).toMatchObject({ orderNo: "VND-0001-000001", status: "placed", projectName: "Shivai Heights", note: "Morning please" });
    // ₹380 + 28% for 10 bags, ₹65 + 18% for 200 kg, ₹150 delivery; the app's price is ignored
    expect(order.items.map((i: any) => i.priceAtOrder)).toEqual([38000, 6500]);
    expect(order.totals).toEqual({ subtotal: 380000 + 1300000, gst: 106400 + 234000, delivery: 15000, grand: 2035400 });
    expect(order.deliveryAddress).toMatchObject({ line: "Plot 12, Shivaji Nagar", city: "Nanded", contactName: "Ravi", contactPhone: "9822000000" });
    expect(order.vendor).toMatchObject({ shopName: "Shree Cement Traders", upiId: "shree@okhdfcbank" });

    expect(product(CEMENT)).toMatchObject({ qtyOnHand: 100, qtyReserved: 10 });
    expect(product(STEEL)).toMatchObject({ qtyOnHand: 1000, qtyReserved: 200 });
    expect(db.movements.docs.map((m: any) => [m.type, m.qty, String(m.refOrderId)])).toEqual([
      ["reserve", 10, order._id],
      ["reserve", 200, order._id],
    ]);
    // first order makes the builder ↔ shop link (step 14)
    expect(db.links.docs).toHaveLength(1);
    expect(db.links.docs[0].firstOrderAt).toBeTruthy();
    await new Promise((r) => setImmediate(r));
    // and the company's activity feed (step 23)
    expect(db.activities.docs).toEqual([
      expect.objectContaining({
        clientId: COMPANY,
        projectId: PROJECT,
        category: "material",
        description: "Order VND-0001-000001 placed with Shree Cement Traders (₹20,354)",
        metadata: expect.objectContaining({ kind: "material_order", event: "placed" }),
      }),
    ]);
    expect(PushNotificationService.sendToUsers).toHaveBeenCalledWith([SHOP], "New order", expect.stringContaining("VND-0001-000001"), expect.objectContaining({ category: "material_order", side: "vendor", orderId: order._id }), expect.anything());
  });

  it("fails the whole order when one item is short, and holds nothing", async () => {
    const { status, body } = await place({ items: [{ productId: CEMENT, qty: 10 }, { productId: SAND, qty: 6 }] });
    expect(status).toBe(409);
    expect(body).toMatchObject({ code: "short", message: "Only 5 brass left of River sand. Lower the quantity and try again." });
    expect(product(CEMENT).qtyReserved).toBe(0);
    expect(db.movements.docs).toHaveLength(0);
    expect(db.orders.docs).toHaveLength(0);
  });

  it("lets only one of two builders take the last units", async () => {
    const results = await Promise.all([place({ items: [{ productId: SAND, qty: 5 }] }), place({ items: [{ productId: SAND, qty: 5 }] })]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(product(SAND)).toMatchObject({ qtyOnHand: 5, qtyReserved: 5, status: "out" });
  });

  it("checks the minimum order on goods including GST", async () => {
    db.vendors.docs.find((v: any) => v._id === SHOP).minOrderValue = 500000;
    const { status, body } = await place({ items: [{ productId: CEMENT, qty: 10 }] }); // ₹4,864
    expect(status).toBe(409);
    expect(body).toMatchObject({ code: "below_minimum", details: { shortBy: 13600 } });
    expect(body.message).toContain("Add ₹136 more");
  });

  it("refuses shops that can't take this order", async () => {
    addProduct("64b0000000000000000c0009", { vendorId: FAR_SHOP });
    const farOrder = { vendorId: FAR_SHOP, items: [{ productId: "64b0000000000000000c0009", qty: 1 }] };
    // too far and not connected: the fix is to connect, so that's what it says
    expect((await place(farOrder)).body.code).toBe("not_connected");
    // once the shop accepts, it takes this builder's orders for any site
    db.links.insert({ vendorId: FAR_SHOP, clientId: COMPANY, status: "connected" });
    expect((await place(farOrder)).status).toBe(201);

    db.links.docs[0].blockedByVendor = true;
    expect((await place({ items: [{ productId: CEMENT, qty: 1 }] })).status).toBe(403);
    db.links.docs[0].blockedByVendor = false;

    db.vendors.docs.find((v: any) => v._id === SHOP).status = "suspended";
    expect((await place({ items: [{ productId: CEMENT, qty: 1 }] })).body.code).toBe("vendor_unavailable");
  });

  it("orders only from shops that accepted the company's request", async () => {
    addProduct("64b0000000000000000c0011", { vendorId: SHOP_2 });
    const order = { vendorId: SHOP_2, items: [{ productId: "64b0000000000000000c0011", qty: 1 }] };

    const none = await place(order);
    expect(none.status).toBe(403);
    expect(none.body).toMatchObject({ code: "not_connected" });
    expect(none.body.message).toContain("send a request");

    db.links.insert({ vendorId: SHOP_2, clientId: COMPANY, status: "requested" });
    const waiting = await place(order);
    expect(waiting.status).toBe(409);
    expect(waiting.body.message).toContain("waiting for this shop to accept");

    db.links.docs.find((l: any) => l.vendorId === SHOP_2).status = "declined";
    expect((await place(order)).body.code).toBe("not_connected");

    db.links.docs.find((l: any) => l.vendorId === SHOP_2).status = "connected";
    expect((await place(order)).status).toBe(201);
    // nothing was held for the refused tries
    expect(product("64b0000000000000000c0011").qtyReserved).toBe(1);
  });

  it("refuses unpriced, other shops' and bad items", async () => {
    expect((await place({ items: [{ productId: UNPRICED, qty: 1 }] })).body.code).toBe("unpriced");
    addProduct("64b0000000000000000c0010", { vendorId: SHOP_2 });
    expect((await place({ items: [{ productId: "64b0000000000000000c0010", qty: 1 }] })).body.code).toBe("product_gone");
    expect((await place({ items: [] })).body.field).toBe("items");
    expect((await place({ items: [{ productId: CEMENT, qty: -1 }] })).status).toBe(400);
    expect((await place({ items: [{ productId: CEMENT, qty: 1 }], requiredBy: "2020-01-01" })).body.field).toBe("requiredBy");
  });

  it("orders from a connected shop for a site without a location, and asks to pin it otherwise", async () => {
    db.projects.docs[0].latitude = undefined;
    db.projects.docs[0].longitude = undefined;
    db.projects.docs[0].city = undefined;
    expect((await place({ items: [{ productId: CEMENT, qty: 1 }] })).status).toBe(201);

    db.links.reset();
    expect((await place({ items: [{ productId: CEMENT, qty: 1 }] })).body.code).toBe("needs_location");
  });

  it("keeps companies and shops out of each other's orders (step 26)", async () => {
    // another company can't order for this project, and can't see its orders
    expect((await place({ items: [{ productId: CEMENT, qty: 1 }] }, OTHER_OWNER)).status).toBe(403);
    const id = await orderAt("placed");
    expect((await orderRoute.GET(req("GET", `/api/orders/${id}`, OTHER_OWNER), ctx(id))).status).toBe(404);
    const theirs = await json(await ordersRoute.GET(req("GET", `/api/orders?clientId=${OTHER_COMPANY}`, OTHER_OWNER)));
    expect(theirs.body.data.orders).toEqual([]);
    expect((await ordersRoute.GET(req("GET", `/api/orders?clientId=${COMPANY}`, OTHER_OWNER))).status).toBe(403);
    // vendors can't use builder routes; another shop can't see or touch it
    expect((await place({ items: [{ productId: CEMENT, qty: 1 }] }, SHOP_LOGIN)).status).toBe(403);
    expect((await vendorOrderRoute.GET(req("GET", "/x", SHOP_2_LOGIN), ctx(id))).status).toBe(404);
    expect((await act(id, { action: "accept" }, SHOP_2_LOGIN)).status).toBe(404);
    expect((await vendorOrdersRoute.GET(req("GET", "/api/vendor/orders", SHOP_2_LOGIN)).then(json)).body.data.orders).toEqual([]);
  });
});

// ─── Vendor actions (step 18) ──────────────────────────────────────────────

describe("vendor order actions", () => {
  it("takes an order from new to delivered, moving stock at dispatch", async () => {
    const id = await orderAt("placed");
    const list = await json(await vendorOrdersRoute.GET(req("GET", "/api/vendor/orders?status=new", SHOP_LOGIN)));
    expect(list.body.data.counts).toEqual({ new: 1, active: 0, done: 0 });
    expect(list.body.data.orders[0]).toMatchObject({ _id: id, builder: { name: "Patil Constructions" }, allowedActions: ["accept", "reject"] });

    expect((await act(id, { action: "accept" })).body.data.status).toBe("accepted");
    expect((await act(id, { action: "pack" })).body.data.status).toBe("packed");
    expect((await act(id, { action: "dispatch", driverPhone: "12" })).body.field).toBe("driverPhone");
    const dispatched = await act(id, { action: "dispatch", driverPhone: "+91 98765 43210", driverName: "Raju", vehicleNo: "mh26ab1234" });
    expect(dispatched.body.data).toMatchObject({ status: "dispatched", dispatchInfo: { driverPhone: "9876543210", vehicleNo: "MH26AB1234" } });
    expect(product(CEMENT)).toMatchObject({ qtyOnHand: 90, qtyReserved: 0 });
    expect(db.movements.docs.map((m: any) => [m.type, m.qty])).toEqual([["reserve", 10], ["dispatch", -10]]);

    const delivered = await act(id, { action: "deliver", images: [{ url: "https://res.cloudinary.com/x/proof.jpg", publicId: "proof" }], receivedBy: "Ravi" });
    expect(delivered.body.data).toMatchObject({ status: "delivered", deliveryProof: { receivedBy: "Ravi", images: [{ url: "https://res.cloudinary.com/x/proof.jpg" }] } });
    expect(delivered.body.data.timeline.map((t: any) => t.status)).toEqual(["placed", "accepted", "packed", "dispatched", "delivered"]);
  });

  it("refuses moves out of order with 409", async () => {
    const id = await orderAt("placed");
    expect((await act(id, { action: "dispatch", driverPhone: "9876543210" })).status).toBe(409);
    expect((await act(id, { action: "deliver" })).status).toBe(409);
    expect((await act(id, { action: "pack" })).body).toMatchObject({ code: "wrong_status" });
    await act(id, { action: "accept" });
    expect((await act(id, { action: "accept" })).status).toBe(409);
    expect((await act(id, { action: "reject", reason: "late" })).status).toBe(409);
    expect((await act(id, { action: "fly" })).status).toBe(400);
  });

  it("rejecting (with a reason) releases the stock and tells the builder", async () => {
    const id = await orderAt("placed");
    expect((await act(id, { action: "reject" })).body.field).toBe("reason");
    const res = await act(id, { action: "reject", reason: "Out of OPC 53 this week" });
    expect(res.body.data).toMatchObject({ status: "rejected", closedReason: "Out of OPC 53 this week" });
    expect(product(CEMENT).qtyReserved).toBe(0);
    await new Promise((r) => setImmediate(r));
    expect(PushNotificationService.sendToClientAdmins).toHaveBeenCalledWith(COMPANY, "Order rejected", expect.stringContaining("Out of OPC 53"), expect.objectContaining({ side: "builder" }), expect.anything());
  });

  it("lets the shop cancel after accepting, with a reason, releasing stock", async () => {
    const id = await orderAt("accepted");
    expect((await act(id, { action: "cancel", reason: "Truck broke down" })).body.data.status).toBe("cancelled");
    expect(product(CEMENT).qtyReserved).toBe(0);
  });
});

// ─── Cancelling (step 20) ──────────────────────────────────────────────────

describe("builder cancelling", () => {
  it("cancels before dispatch and releases stock", async () => {
    const id = await orderAt("accepted");
    expect((await cancel(id, "")).body.field).toBe("reason");
    const res = await cancel(id, "Plan changed");
    expect(res.body.data.status).toBe("cancelled");
    expect(product(CEMENT)).toMatchObject({ qtyReserved: 0, qtyOnHand: 100 });
    expect(db.movements.docs.map((m: any) => m.type)).toEqual(["reserve", "release"]);
  });

  it("can't cancel after dispatch", async () => {
    const id = await orderAt("dispatched");
    const res = await cancel(id, "Too late");
    expect(res.status).toBe(409);
    expect(product(CEMENT)).toMatchObject({ qtyOnHand: 90, qtyReserved: 0 });
  });

  it("lets staff cancel only orders they placed", async () => {
    const id = await orderAt("placed");
    expect((await cancel(id, "Not mine", BUYER)).status).toBe(403);
    const mine = (await place({ items: [{ productId: CEMENT, qty: 1 }] }, BUYER)).body.data.order._id;
    expect((await cancel(mine, "Wrong size", BUYER)).status).toBe(200);
  });
});

// ─── Staff requests (step 24) ──────────────────────────────────────────────

describe("staff permission to order", () => {
  it("turns an order from staff without permission into a request, held until approved", async () => {
    const { status, body } = await place({ items: [{ productId: CEMENT, qty: 10 }] }, ENGINEER);
    expect(status).toBe(201);
    expect(body.data).toMatchObject({ requested: true, order: { status: "requested", placedByName: "Ravi Patil" } });
    expect(product(CEMENT).qtyReserved).toBe(0);
    // the shop doesn't see it
    expect((await json(await vendorOrdersRoute.GET(req("GET", "/api/vendor/orders", SHOP_LOGIN)))).body.data.orders).toEqual([]);
    await new Promise((r) => setImmediate(r));
    expect(PushNotificationService.sendToClientAdmins).toHaveBeenCalledWith(COMPANY, "Order needs approval", expect.any(String), expect.anything(), expect.objectContaining({ excludeUserId: ENGINEER_STAFF_ID }));

    const id = body.data.order._id;
    const approve = (login: string, b: Record<string, unknown>) => approveRoute.POST(req("POST", `/api/orders/${id}/approve`, login, b), ctx(id)).then(json);
    expect((await approve(ENGINEER, { approve: true })).status).toBe(403);
    const approved = await approve(OWNER, { approve: true });
    expect(approved.body.data.status).toBe("placed");
    expect(product(CEMENT).qtyReserved).toBe(10);
    expect((await approve(OWNER, { approve: true })).status).toBe(409);
  });

  it("lets staff with the permission order directly, and admins decline requests", async () => {
    expect((await place({ items: [{ productId: CEMENT, qty: 1 }] }, BUYER)).body.data.requested).toBe(false);
    const id = (await place({ items: [{ productId: CEMENT, qty: 1 }] }, ENGINEER)).body.data.order._id;
    const declined = await approveRoute.POST(req("POST", `/api/orders/${id}/approve`, OWNER, { approve: false, reason: "Use the old stock" }), ctx(id)).then(json);
    expect(declined.body.data).toMatchObject({ status: "cancelled", closedReason: "Use the old stock" });
    expect(product(CEMENT).qtyReserved).toBe(1); // only BUYER's order holds stock
  });
});

// ─── Receiving (step 19) ───────────────────────────────────────────────────

describe("receiving an order", () => {
  it("adds the material through Add Stock and records the order as received", async () => {
    const id = await orderAt("delivered", [{ productId: CEMENT, qty: 10 }, { productId: STEEL, qty: 200 }]);
    const res = await receive(id, {
      items: [{ productId: CEMENT, qtyReceived: 10 }, { productId: STEEL, qtyReceived: 200 }],
      paymentStatus: "partial",
      amountPaid: 10000,
      commitmentDate: "2027-01-15",
      billImages: [{ url: "https://res.cloudinary.com/x/bill.jpg" }],
      receivedBy: "Ravi",
    });
    expect(res.status).toBe(200);
    expect(res.body.data.order).toMatchObject({ status: "received", canReview: true, payment: { status: "partial", amountPaid: 1000000 } });

    // What Add Stock was given: the builder's sign-in, cost per unit with GST, the shop as contractor
    const call = (addStockRoute as jest.Mock).mock.calls[0][0] as Request;
    expect(call.headers.get("authorization")).toMatch(/^Bearer /);
    const items = mockAddStockBodies[0];
    expect(items).toEqual([
      expect.objectContaining({ projectId: PROJECT, materialName: "UltraTech OPC 53", unit: "bags", qnt: 10, perUnitCost: 486.4, contractor_name: "Shree Cement Traders", paymentStatus: "partial", commitmentDate: "2027-01-15T00:00:00.000Z" }),
      expect.objectContaining({ materialName: "TMT 12 mm", unit: "kg", qnt: 200, perUnitCost: 76.7 }),
    ]);
    // ₹10,000 split by value: ₹4,864 and ₹15,340 of goods
    expect(items[0].amountPaid + items[1].amountPaid).toBeCloseTo(10000, 2);
    expect(orderDoc(id).materialActivityIds).toEqual(["64b0000000000000000ac001"]);
    // the pair's totals (step 14)
    expect(db.links.docs[0]).toMatchObject({ orderCount: 1, totalValue: 486400 + 1534000 });
  });

  it("handles a short delivery: part received, the rest sent, then received", async () => {
    const id = await orderAt("dispatched", [{ productId: CEMENT, qty: 10 }]);
    const first = await receive(id, { items: [{ productId: CEMENT, qtyReceived: 6 }] });
    expect(first.body.data.order).toMatchObject({ status: "partially_received", items: [{ qtyDelivered: 6 }] });
    expect((await receive(id, { items: [{ productId: CEMENT, qtyReceived: 4 }] })).status).toBe(409); // shop must send the rest first

    expect((await act(id, { action: "dispatch_rest" })).body.data.status).toBe("dispatched");
    expect((await receive(id, { items: [{ productId: CEMENT, qtyReceived: 5 }] })).body.message).toContain("Only 4 bags");
    const second = await receive(id, { items: [{ productId: CEMENT, qtyReceived: 4 }] });
    expect(second.body.data.order).toMatchObject({ status: "received", items: [{ qtyDelivered: 10 }] });
    expect(db.links.docs[0].orderCount).toBe(1); // one order, two receipts
    expect((addStockRoute as jest.Mock).mock.calls).toHaveLength(2);
  });

  it("lets the shop close a short delivery and put the rest back in stock", async () => {
    const id = await orderAt("dispatched", [{ productId: CEMENT, qty: 10 }]);
    await receive(id, { items: [{ productId: CEMENT, qtyReceived: 7 }] });
    const closed = await act(id, { action: "close_shortfall", reason: "3 bags were damaged, kept back", restock: true });
    expect(closed.body.data).toMatchObject({ status: "received", closedReason: "3 bags were damaged, kept back" });
    expect(product(CEMENT).qtyOnHand).toBe(93);
  });

  it("checks what arrived, payment details and who is receiving", async () => {
    const id = await orderAt("placed");
    expect((await receive(id, { items: [{ productId: CEMENT, qtyReceived: 10 }] })).status).toBe(409); // not dispatched
    await act(id, { action: "accept" });
    await act(id, { action: "dispatch", driverPhone: "9876543210" });
    expect((await receive(id, { items: [{ productId: CEMENT, qtyReceived: 0 }] })).body.field).toBe("items");
    expect((await receive(id, { items: [{ productId: CEMENT, qtyReceived: 10 }], paymentStatus: "unpaid" })).body.field).toBe("commitmentDate");
    expect((await receive(id, { items: [{ productId: CEMENT, qtyReceived: 10 }], paymentStatus: "partial", amountPaid: 999999 })).body.field).toBe("amountPaid");
    // a staff member without Add Materials can't receive
    expect((await receive(id, { items: [{ productId: CEMENT, qtyReceived: 10 }] }, BUYER)).status).toBe(403);
    expect((addStockRoute as jest.Mock).mock.calls).toHaveLength(0);
    // a staff member with it can
    expect((await receive(id, { items: [{ productId: CEMENT, qtyReceived: 10 }] }, ENGINEER)).status).toBe(200);
  });

  it("never adds the same delivery twice, and frees the order if Add Stock fails", async () => {
    const id = await orderAt("dispatched");
    const [a, b] = await Promise.all([
      receive(id, { items: [{ productId: CEMENT, qtyReceived: 10 }] }),
      receive(id, { items: [{ productId: CEMENT, qtyReceived: 10 }] }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect((addStockRoute as jest.Mock).mock.calls).toHaveLength(1);

    const id2 = await orderAt("dispatched");
    (addStockRoute as jest.Mock).mockImplementationOnce(async () => new Response(JSON.stringify({ success: false, error: "db down" }), { status: 500 }));
    expect((await receive(id2, { items: [{ productId: CEMENT, qtyReceived: 10 }] })).status).toBe(502);
    expect(orderDoc(id2)).toMatchObject({ status: "dispatched" });
    expect(orderDoc(id2).receiveLock).toBeUndefined();
  });
});

// ─── Paying shops ──────────────────────────────────────────────────────────

describe("paying shops", () => {
  const pay = (body: Record<string, unknown>, login = OWNER, shop = SHOP) =>
    supplierPaymentsRoute
      .POST(req("POST", `/api/suppliers/${shop}/payments`, login, { clientId: COMPANY, ...body }), { params: Promise.resolve({ vendorId: shop }) })
      .then(json);
  const account = (login = OWNER) =>
    supplierRoute
      .GET(req("GET", `/api/suppliers/${SHOP}?clientId=${COMPANY}`, login), { params: Promise.resolve({ vendorId: SHOP }) })
      .then(json);
  const unpaid = { paymentStatus: "unpaid", commitmentDate: "2027-01-15" };

  it("owes for what arrived, settles the oldest orders first and updates the project's material", async () => {
    // ₹486.40 a bag with GST, plus the shop's ₹150 delivery
    const first = await orderAt("delivered", [{ productId: CEMENT, qty: 10 }]); // ₹5,014
    const second = await orderAt("delivered", [{ productId: CEMENT, qty: 5 }]); // ₹2,582
    await orderAt("dispatched", [{ productId: CEMENT, qty: 2 }]); // not received: owes nothing yet
    await receive(first, { items: [{ productId: CEMENT, qtyReceived: 10 }], ...unpaid });
    await receive(second, { items: [{ productId: CEMENT, qtyReceived: 5 }], ...unpaid });
    expect(mockAddStockBodies[0][0].mergeIfExists).toBe(false); // its own batch, so payments reach only it
    expect(orderDoc(first).materialBatchIds).toEqual(["64b00000000000000000b001"]);

    const list = await suppliersRoute.GET(req("GET", `/api/suppliers?clientId=${COMPANY}`, OWNER)).then(json);
    expect(list.body.data.totals).toEqual({ due: 759600, shopsOwed: 1 });
    expect(list.body.data.suppliers[0]).toMatchObject({ vendorId: SHOP, billed: 759600, paid: 0, due: 759600 });

    const res = await pay({ amount: 6000, method: "upi", note: "GPay ref 123" });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      total: 600000,
      applied: [
        { orderId: first, amount: 501400 },
        { orderId: second, amount: 98600 },
      ],
      warnings: [],
    });
    expect(orderDoc(first).payment).toMatchObject({ status: "paid", amountPaid: 501400 });
    expect(orderDoc(second).payment).toMatchObject({ status: "partial", amountPaid: 98600 });
    expect(orderDoc(second).payment.history).toEqual([expect.objectContaining({ amount: 98600, method: "upi", note: "GPay ref 123", byName: "owner" })]);

    // The project's material batches got the same payment, with the builder's sign-in
    expect(mockMaterialPayments.map((p) => p.body)).toEqual([
      { projectId: PROJECT, clientId: COMPANY, materialIds: ["64b00000000000000000b001"], amountPaid: 5014 },
      { projectId: PROJECT, clientId: COMPANY, materialIds: ["64b00000000000000000b002"], amountPaid: 986 },
    ]);
    expect(mockMaterialPayments[0].auth).toMatch(/^Bearer /);
    // and the shop hears about it
    expect(PushNotificationService.sendToUsers).toHaveBeenCalledWith(
      [SHOP],
      "Payment recorded",
      "Patil Constructions recorded ₹6,000 paid to you for 2 orders.",
      expect.objectContaining({ category: "vendor_customer" })
    );

    const acc = await account();
    expect(acc.status).toBe(200);
    expect(acc.body.data.shop).toMatchObject({ shopName: "Shree Cement Traders", upiId: "shree@okhdfcbank" });
    expect(acc.body.data.balance).toEqual({ billed: 759600, paid: 600000, due: 159600, unpaidOrders: 1 });
    expect(acc.body.data.orders).toHaveLength(3);
    expect(acc.body.data.payments.map((p: any) => p.amount).sort()).toEqual([501400, 98600].sort());

    // The shop sees what each builder still owes
    const customers = await customersRoute.GET(req("GET", "/api/vendor/links", SHOP_LOGIN)).then(json);
    expect(customers.body.data.customers[0]).toMatchObject({ clientId: COMPANY, outstanding: 159600 });
  });

  it("pays one order, and refuses more than is owed, bad input, staff and other companies", async () => {
    const id = await orderAt("delivered", [{ productId: CEMENT, qty: 10 }]);
    await receive(id, { items: [{ productId: CEMENT, qtyReceived: 10 }], ...unpaid });

    expect((await pay({ amount: 6000, method: "cash" })).body).toMatchObject({ field: "amount", message: expect.stringContaining("₹5,014") });
    expect((await pay({ amount: 0, method: "cash" })).body.field).toBe("amount");
    expect((await pay({ amount: 100, method: "barter" })).body.field).toBe("method");
    expect((await pay({ amount: 100, method: "cash" }, ENGINEER)).status).toBe(403);
    expect((await pay({ amount: 100, method: "cash" }, OTHER_OWNER)).status).toBe(403);
    expect((await account(SHOP_LOGIN)).status).toBe(403);

    const one = await pay({ amount: 5014, method: "cheque", orderId: id });
    expect(one.body.data.applied).toEqual([{ orderId: id, orderNo: orderDoc(id).orderNo, amount: 501400 }]);
    expect((await pay({ amount: 1, method: "cash", orderId: id })).body.message).toBe("This order is already paid");
    expect((await pay({ amount: 1, method: "cash" })).body.message).toBe("Nothing is owed to this shop");
  });

  it("bills a part delivery for what arrived, and paying in full at receipt covers delivery", async () => {
    const id = await orderAt("dispatched", [{ productId: CEMENT, qty: 10 }]);
    const res = await receive(id, { items: [{ productId: CEMENT, qtyReceived: 6 }], paymentStatus: "full" });
    // 6 × ₹486.40 + ₹150 delivery
    expect(res.body.data.order).toMatchObject({ status: "partially_received", billed: 306840, due: 0, payment: { status: "paid", amountPaid: 306840 } });
    expect(orderDoc(id).payment.history).toEqual([expect.objectContaining({ amount: 306840, atReceipt: true })]);
  });

  // The details page pays material batches directly (POST /api/material/payment)
  const sitePays = (batchId: string, rupeesPaid: number) => {
    const project = db.projects.docs.find((p: any) => String(p._id) === PROJECT);
    project.MaterialAvailable = [
      ...(project.MaterialAvailable ?? []).filter((m: any) => String(m._id) !== batchId),
      { _id: batchId, amountPaid: rupeesPaid, paymentStatus: "partial" },
    ];
  };

  it("carries a payment made on the details page to the shop's order, once", async () => {
    const id = await orderAt("delivered", [{ productId: CEMENT, qty: 10 }]); // ₹4,864 goods + ₹150 delivery
    await receive(id, { items: [{ productId: CEMENT, qtyReceived: 10 }], ...unpaid });
    const batch = orderDoc(id).materialBatchIds[0];

    sitePays(batch, 2000);
    const applied = await syncOrderPaymentsFromSite({ clientId: COMPANY, projectId: PROJECT, batchIds: [batch] }, { byName: "owner", notify: true });
    expect(applied).toEqual([expect.objectContaining({ orderId: id, amount: 200000 })]);
    expect(orderDoc(id).payment).toMatchObject({ status: "partial", amountPaid: 200000 });
    expect(orderDoc(id).payment.history).toEqual([expect.objectContaining({ amount: 200000, note: "Paid on the site's material page", byName: "owner" })]);
    await new Promise((r) => setTimeout(r, 0)); // the shop is told in the background
    expect(PushNotificationService.sendToUsers).toHaveBeenCalledWith(
      [SHOP],
      "Payment recorded",
      expect.stringContaining("₹2,000"),
      expect.objectContaining({ category: "vendor_customer" })
    );

    // Running again changes nothing
    expect(await syncOrderPaymentsFromSite({ clientId: COMPANY, projectId: PROJECT })).toEqual([]);
    expect(orderDoc(id).payment.history).toHaveLength(1);

    // A second site payment adds only its share; never more than the order owes
    sitePays(batch, 4864);
    await syncOrderPaymentsFromSite({ clientId: COMPANY, projectId: PROJECT, batchIds: [batch] });
    expect(orderDoc(id).payment.amountPaid).toBe(486400); // the ₹150 delivery is still owed
  });

  it("doesn't count a payment from the shop account twice", async () => {
    const id = await orderAt("delivered", [{ productId: CEMENT, qty: 10 }]);
    await receive(id, { items: [{ productId: CEMENT, qtyReceived: 10 }], ...unpaid });
    await pay({ amount: 3000, method: "upi" }); // updates the order and (in the app) the batch
    sitePays(orderDoc(id).materialBatchIds[0], 3000);
    expect(await syncOrderPaymentsFromSite({ clientId: COMPANY, vendorId: SHOP })).toEqual([]);
    expect(orderDoc(id).payment.amountPaid).toBe(300000);
  });

  it("shows earlier site payments to the shop when it opens the customer", async () => {
    const id = await orderAt("delivered", [{ productId: CEMENT, qty: 10 }]);
    await receive(id, { items: [{ productId: CEMENT, qtyReceived: 10 }], ...unpaid });
    sitePays(orderDoc(id).materialBatchIds[0], 1000); // paid before this sync existed

    const page = await vendorCustomerRoute
      .GET(req("GET", `/api/vendor/customers/${COMPANY}`, SHOP_LOGIN), { params: Promise.resolve({ clientId: COMPANY }) })
      .then(json);
    expect(page.status).toBe(200);
    expect(page.body.data.balance).toMatchObject({ paid: 100000, due: 501400 - 100000 });
    expect(page.body.data.payments).toEqual([expect.objectContaining({ amount: 100000 })]);
  });

  it("works out money per order and spreads a payment oldest first", () => {
    const items = [{ qty: 10, qtyDelivered: 4, priceAtOrder: 10000, gstRate: 18 }] as any;
    const totals = { subtotal: 100000, gst: 18000, delivery: 5000, grand: 123000 };
    expect(orderMoney({ status: "dispatched", items, totals, payment: { amountPaid: 0 } } as any)).toMatchObject({ billed: 0, due: 0 });
    expect(orderMoney({ status: "partially_received", items, totals, payment: { amountPaid: 10000 } } as any)).toEqual({
      billed: 4 * 11800 + 5000,
      paid: 10000,
      due: 42200,
      paymentStatus: "partial",
    });
    const all = [{ ...items[0], qtyDelivered: 10 }];
    expect(orderMoney({ status: "received", items: all, totals, payment: { amountPaid: 123000 } } as any)).toMatchObject({ due: 0, paymentStatus: "paid" });

    expect(allocatePayment([{ id: "a", due: 300 }, { id: "b", due: 0 }, { id: "c", due: 500 }], 600)).toEqual([
      { id: "a", amount: 300 },
      { id: "c", amount: 300 },
    ]);
  });
});

// ─── Reviews and reports (step 25) ─────────────────────────────────────────

describe("reviews and reports", () => {
  const review = (body: Record<string, unknown>, login = OWNER) => reviewsRoute.POST(req("POST", "/api/vendor/reviews", login, body)).then(json);

  it("allows one review per received order and keeps the average", async () => {
    const open = await orderAt("placed");
    expect((await review({ orderId: open, rating: 5, onTime: true, qualityOk: true })).status).toBe(409);

    const a = await orderAt("dispatched");
    await receive(a, { items: [{ productId: CEMENT, qtyReceived: 10 }] });
    const b = await orderAt("dispatched");
    await receive(b, { items: [{ productId: CEMENT, qtyReceived: 10 }] });

    expect((await review({ orderId: a, rating: 6, onTime: true, qualityOk: true })).body.field).toBe("rating");
    expect((await review({ orderId: a, rating: 5, onTime: true, qualityOk: true, comment: "Fast" })).status).toBe(201);
    expect((await review({ orderId: a, rating: 1, onTime: false, qualityOk: false })).status).toBe(409);
    expect((await review({ orderId: b, rating: 2, onTime: false, qualityOk: true }, OTHER_OWNER)).status).toBe(404);
    await review({ orderId: b, rating: 2, onTime: false, qualityOk: true });
    expect(db.vendors.docs.find((v: any) => v._id === SHOP)).toMatchObject({ ratingAvg: 3.5, ratingCount: 2 });

    const list = await json(await reviewsRoute.GET(req("GET", `/api/vendor/reviews?vendorId=${SHOP}`, OWNER)));
    expect(list.body.data).toMatchObject({ ratingAvg: 3.5, ratingCount: 2, total: 2 });
    expect(JSON.stringify(list.body)).not.toContain(COMPANY); // who wrote it is never shown
    const own = await json(await reviewsRoute.GET(req("GET", "/api/vendor/reviews", SHOP_LOGIN)));
    expect(own.body.data.total).toBe(2);
  });

  it("hides a shop reported by 3 different builders until the super-admin clears it", async () => {
    const report = (login: string, clientId: string) =>
      reportRoute.POST(req("POST", "/api/vendor/report", login, { vendorId: SHOP, clientId, reason: "Sent the wrong grade twice" })).then(json);
    const third = "64b000000000000000000a03";
    db.clients.insert({ _id: third, name: "Third Builder" });
    db.admins.insert({ _id: "64b000000000000000000a13", email: "owner@third.in", clientId: third });
    mockLogins["64b000000000000000000007"] = { _id: "64b000000000000000000007", email: "owner@third.in", userType: "admin", tokenVersion: 0 };

    const visible = async () =>
      (await json(await vendorsSearch.GET(req("GET", `/api/marketplace/vendors?projectId=${PROJECT}`, OWNER)))).body.data.vendors.map((v: any) => v.vendorId);
    expect(await visible()).toContain(SHOP);

    expect((await report(OWNER, COMPANY)).body.data.held).toBe(false);
    expect((await report(OWNER, COMPANY)).body.data.held).toBe(false); // same builder again doesn't count twice
    expect((await report(OTHER_OWNER, OTHER_COMPANY)).body.data.held).toBe(false);
    expect((await report("64b000000000000000000007", third)).body.data.held).toBe(true);
    expect(db.vendors.docs.find((v: any) => v._id === SHOP).reportCount).toBe(3);
    expect(await visible()).not.toContain(SHOP);
    expect((await place({ items: [{ productId: CEMENT, qty: 1 }] })).status).toBe(409);

    await clearVendorReports(SHOP);
    expect(await visible()).toContain(SHOP);
    // old reports no longer count; one new one doesn't hide it again
    expect((await report(OWNER, COMPANY)).body.data.held).toBe(false);
  });

  it("shows badges and completed orders on shop cards", async () => {
    db.vendors.docs.find((v: any) => v._id === SHOP).liveAt = new Date().toISOString();
    const a = await orderAt("dispatched");
    await receive(a, { items: [{ productId: CEMENT, qtyReceived: 10 }] });
    const { body } = await json(await vendorsSearch.GET(req("GET", `/api/marketplace/vendors?projectId=${PROJECT}`, OWNER)));
    const shop = body.data.vendors.find((v: any) => v.vendorId === SHOP);
    expect(shop).toMatchObject({ isNew: true, gstRegistered: true, completedOrders: 1 });
    expect(JSON.stringify(body)).not.toContain("27AAAAA0000A1Z5"); // the GSTIN itself isn't sent
  });
});

// ─── Small helpers ─────────────────────────────────────────────────────────

describe("helpers", () => {
  it("splits a payment by value in whole paise", () => {
    expect(splitAmount(100, [1, 1, 1])).toEqual([33.33, 33.33, 33.34]);
    expect(splitAmount(0, [5, 5])).toEqual([0, 0]);
    expect(unitPriceWithGst(38000, 28)).toBe(48640);
  });

  it("writes a notification for every order event", () => {
    const order = { _id: "x", orderNo: "VND-0001-000009", vendorId: SHOP, clientId: COMPANY, items: [1, 2], totals: { grand: 486400 }, dispatchInfo: { driverName: "Raju", driverPhone: "9876543210" } };
    expect(messagesFor(order, "dispatched")[0]).toMatchObject({ to: "builder", body: expect.stringContaining("Raju, 9876543210") });
    expect(messagesFor(order, "placed")[0]).toMatchObject({ to: "vendor", body: "VND-0001-000009: 2 items, ₹4,864. Accept it soon." });
    for (const event of ["requested", "request_approved", "request_declined", "accepted", "rejected", "delivered", "cancelled_by_builder", "cancelled_by_vendor", "shortfall_closed", "received", "partially_received"] as const) {
      expect(messagesFor(order, event).length).toBeGreaterThan(0);
    }
  });

  it("writes the daily low-stock message", () => {
    expect(lowStockMessage(0, 0, [])).toBeNull();
    expect(lowStockMessage(2, 3, ["OPC 53", "PPC", "TMT 8", "Sand", "Grit"])?.body).toBe(
      "2 out of stock and 3 running low: OPC 53, PPC, TMT 8, …. Update your stock so builders see the right status."
    );
  });
});
