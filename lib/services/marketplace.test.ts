/* eslint-disable @typescript-eslint/no-explicit-any -- in-memory Mongo mocks */
// Builder marketplace (plan step 16): shops that deliver to a site, product
// search, price comparison, pinning the site, access, and the 60-second cache.
// Collections are in memory; $geoNear uses real great-circle distances.

const mockLogins: Record<string, any> = {};
const mockAdmins: Record<string, any> = {};
const mockStaff: Record<string, any> = {};
const mockRedis = { on: false, store: new Map<string, string>(), gets: 0 };

jest.mock("@/lib/redis", () => {
  const fake = {
    get: async (k: string) => (mockRedis.gets++, mockRedis.store.get(k) ?? null),
    set: async (k: string, v: string) => (mockRedis.store.set(k, v), "OK"),
    incr: async (k: string) => {
      const n = Number(mockRedis.store.get(k) ?? 0) + 1;
      mockRedis.store.set(k, String(n));
      return n;
    },
  };
  return {
    get client() {
      return mockRedis.on ? fake : null;
    },
    safeRedisOperation: async (op: () => unknown, fallback: unknown) => fallback,
  };
});
jest.mock("@/lib/db", () => ({ __esModule: true, default: jest.fn(async () => undefined) }));
jest.mock("@/lib/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock("@/lib/models/Xsite/LoginUsers", () => {
  const q = (v: unknown) => {
    const r: any = { select: () => r, lean: async () => (v ? JSON.parse(JSON.stringify(v)) : null) };
    return r;
  };
  return { LoginUser: { findById: (id: string) => q(mockLogins[id] ?? null) } };
});
jest.mock("@/lib/models/users/Admin", () => {
  const q = (v: unknown) => {
    const r: any = { select: () => r, lean: async () => v ?? null };
    return r;
  };
  return { Admin: { findOne: ({ email }: any) => q(Object.values(mockAdmins).find((a: any) => a.email === email)) } };
});
jest.mock("@/lib/models/users/Staff", () => {
  const q = (v: unknown) => {
    const r: any = { select: () => r, lean: async () => v ?? null };
    return r;
  };
  return { Staff: { findOne: ({ email }: any) => q(Object.values(mockStaff).find((s: any) => s.email === email)) } };
});
jest.mock("@/lib/models/Project", () => {
  const { memoryCollection } = jest.requireActual("@/lib/testing/memoryMongo");
  return { Projects: memoryCollection() };
});
jest.mock("@/lib/models/Xsite/Vendor", () => {
  const { memoryCollection } = jest.requireActual("@/lib/testing/memoryMongo");
  return { Vendor: memoryCollection() };
});
jest.mock("@/lib/models/Xsite/VendorLink", () => {
  const { memoryCollection } = jest.requireActual("@/lib/testing/memoryMongo");
  return { VendorLink: memoryCollection() };
});
jest.mock("@/lib/models/Xsite/MaterialOrder", () => {
  const actual = jest.requireActual("@/lib/models/Xsite/MaterialOrder");
  const { memoryCollection } = jest.requireActual("@/lib/testing/memoryMongo");
  return { ...actual, MaterialOrder: memoryCollection() };
});
jest.mock("@/lib/models/Xsite/VendorProduct", () => {
  const actual = jest.requireActual("@/lib/models/Xsite/VendorProduct");
  const { memoryCollection } = jest.requireActual("@/lib/testing/memoryMongo");
  return { ...actual, VendorProduct: memoryCollection() };
});

import { NextRequest } from "next/server";
import { signUserToken } from "@/lib/auth/session";
import { Projects } from "@/lib/models/Project";
import { Vendor } from "@/lib/models/Xsite/Vendor";
import { VendorLink } from "@/lib/models/Xsite/VendorLink";
import { computeStatus, VendorProduct } from "@/lib/models/Xsite/VendorProduct";
import { bumpMarketplaceOnWrite, marketplaceChanged } from "@/lib/services/marketplaceCache";
import * as vendorsRoute from "@/app/api/marketplace/vendors/route";
import * as productsRoute from "@/app/api/marketplace/products/route";
import * as compareRoute from "@/app/api/marketplace/compare/route";
import * as locationRoute from "@/app/api/project/[id]/location/route";
import { priceWithGst } from "./marketplace";

const projects = Projects as any;
const vendors = Vendor as any;
const links = VendorLink as any;
const products = VendorProduct as any;

const COMPANY = "64b000000000000000000a01";
const OTHER_COMPANY = "64b000000000000000000a02";
const PROJECT = "64b000000000000000000b01";
const UNPINNED = "64b000000000000000000b02";
const NOWHERE = "64b000000000000000000b03";

const ADMIN = "64b000000000000000000001";
const STAFF = "64b000000000000000000002";
const SHOP_LOGIN = "64b000000000000000000003";
const OTHER_ADMIN = "64b000000000000000000004";

// Nanded; 0.009° of latitude is about 1 km
const SITE = { lng: 77.321, lat: 19.1383 };
const at = (kmNorth: number) => ({ type: "Point", coordinates: [SITE.lng, SITE.lat + kmNorth * 0.008993] });

const NEAR = "64b000000000000000000f01"; // 3 km, delivers 25 km
const FAR_SMALL = "64b000000000000000000f02"; // 40 km, delivers 25 km: doesn't reach
const FAR_BIG = "64b000000000000000000f03"; // 40 km south, delivers 50 km: favourite
const SUSPENDED = "64b000000000000000000f04";
const I_BLOCKED = "64b000000000000000000f05";
const BLOCKED_ME = "64b000000000000000000f06";
const IN_SETUP = "64b000000000000000000f07";

const shop = (id: string, name: string, km: number, radius: number, over: Record<string, unknown> = {}) => ({
  _id: id,
  shopName: name,
  status: "active",
  location: at(km),
  deliveryRadiusKm: radius,
  address: { city: "Nanded" },
  categories: ["Cement"],
  minOrderValue: 0,
  deliveryCharge: 0,
  ratingAvg: 0,
  ratingCount: 0,
  ...over,
});

let productSeq = 0;
const product = (vendorId: string, over: Record<string, unknown> = {}) => {
  const doc: any = {
    _id: `64b0000000000000000c${String(++productSeq).padStart(4, "0")}`,
    vendorId,
    masterSku: "CEM-OPC53-ULT-50",
    name: "UltraTech OPC 53 Cement",
    category: "Cement",
    brand: "UltraTech",
    grade: "OPC 53",
    unit: "bags",
    specs: {},
    images: [],
    searchTokens: [],
    price: { amount: 38000, gstRate: 28, inclGst: false },
    purchasePrice: { amount: 33000 }, // the shop's own cost: never shown to builders
    qtyOnHand: 500,
    qtyReserved: 0,
    reorderLevel: 20,
    isActive: true,
    ...over,
  };
  doc.status = computeStatus(doc);
  return products.insert(doc);
};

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
const getVendors = (qs: string, login = ADMIN) => vendorsRoute.GET(req("GET", `/api/marketplace/vendors?${qs}`, login)).then(json);
const getProducts = (qs: string, login = ADMIN) => productsRoute.GET(req("GET", `/api/marketplace/products?${qs}`, login)).then(json);
const compare = (qs: string, login = ADMIN) => compareRoute.GET(req("GET", `/api/marketplace/compare?${qs}`, login)).then(json);
const pin = (projectId: string, body: unknown, login = ADMIN) =>
  locationRoute
    .PATCH(req("PATCH", `/api/project/${projectId}/location`, login, body), { params: Promise.resolve({ id: projectId }) })
    .then(json);

beforeEach(() => {
  process.env.JWT_SECRET = "test-jwt-secret";
  for (const c of [projects, vendors, links, products]) c.reset();
  mockRedis.on = false;
  mockRedis.store.clear();
  mockRedis.gets = 0;

  mockLogins[ADMIN] = { _id: ADMIN, email: "admin@build.in", userType: "admin", tokenVersion: 0 };
  mockLogins[STAFF] = { _id: STAFF, email: "site@build.in", userType: "staff", tokenVersion: 0 };
  mockLogins[SHOP_LOGIN] = { _id: SHOP_LOGIN, email: "shop@v.in", userType: "vendor", tokenVersion: 0 };
  mockLogins[OTHER_ADMIN] = { _id: OTHER_ADMIN, email: "admin@other.in", userType: "admin", tokenVersion: 0 };
  mockAdmins.a = { _id: "64b000000000000000000a11", email: "admin@build.in", clientId: COMPANY };
  mockAdmins.b = { _id: "64b000000000000000000a12", email: "admin@other.in", clientId: OTHER_COMPANY };
  mockStaff.s = { _id: "64b000000000000000000d01", email: "site@build.in", role: "site-engineer", clients: [{ clientId: COMPANY }] };

  projects.insert({ _id: PROJECT, name: "Shivai Heights", clientId: COMPANY, city: "Nanded", latitude: SITE.lat, longitude: SITE.lng });
  projects.insert({ _id: UNPINNED, name: "Old Site", clientId: COMPANY, city: "nanded " });
  projects.insert({ _id: NOWHERE, name: "No Address", clientId: COMPANY, latitude: 0, longitude: 0 });

  vendors.insert(shop(NEAR, "Shree Cement Traders", 3, 25, { minOrderValue: 500000, deliveryCharge: 15000, categories: ["Cement", "Steel"] }));
  vendors.insert(shop(FAR_SMALL, "Small Radius Shop", 40, 25));
  vendors.insert(shop(FAR_BIG, "Big Radius Depot", -40, 50, { address: { city: "Hingoli" } }));
  vendors.insert(shop(SUSPENDED, "Suspended Shop", 1, 25, { status: "suspended" }));
  vendors.insert(shop(I_BLOCKED, "Blocked By Builder", 2, 25));
  vendors.insert(shop(BLOCKED_ME, "Blocks Builder", 2, 25));
  vendors.insert(shop(IN_SETUP, "Not Live Yet", 2, 25, { status: "setup" }));

  // An old link (no status) counts as connected; NEAR accepted the builder's request
  links.insert({ vendorId: FAR_BIG, clientId: COMPANY, isFavourite: true });
  links.insert({ vendorId: NEAR, clientId: COMPANY, status: "connected" });
  links.insert({ vendorId: I_BLOCKED, clientId: COMPANY, blockedByClient: true });
  links.insert({ vendorId: BLOCKED_ME, clientId: COMPANY, blockedByVendor: true });
  // another builder's block doesn't affect this one
  links.insert({ vendorId: NEAR, clientId: OTHER_COMPANY, blockedByClient: true });
});

describe("shops near the site", () => {
  it("lists only live shops whose delivery radius reaches the site, favourites first", async () => {
    const { status, body } = await getVendors(`projectId=${PROJECT}`);
    expect(status).toBe(200);
    expect(body.data.matchedBy).toBe("distance");
    expect(body.data.site).toEqual({ projectId: PROJECT, name: "Shivai Heights", city: "Nanded", pinned: true });
    expect(body.data.vendors.map((v: any) => [v.shopName, v.distanceKm, v.isFavourite])).toEqual([
      ["Big Radius Depot", 40, true],
      ["Shree Cement Traders", 3, false],
    ]);
    expect(body.data.vendors[1]).toMatchObject({ minOrderValue: 500000, deliveryCharge: 15000, categories: ["Cement", "Steel"] });
    expect(body.data.vendors.map((v: any) => v.connection)).toEqual(["connected", "connected"]);
  });

  it("lists shops not connected yet with their status, after the connected ones", async () => {
    links.docs.find((l: any) => l.vendorId === NEAR && l.clientId === COMPANY).status = "requested";
    links.insert({ vendorId: FAR_SMALL, clientId: OTHER_COMPANY, status: "connected" });
    const { body } = await getVendors(`projectId=${UNPINNED}`);
    expect(body.data.vendors.map((v: any) => [v.shopName, v.connection])).toEqual([
      // connected (an old link): listed though it's in another city
      ["Big Radius Depot", "connected"],
      ["Shree Cement Traders", "requested"],
      // another company's connection doesn't count
      ["Small Radius Shop", "none"],
    ]);
  });

  it("filters by category", async () => {
    const { body } = await getVendors(`projectId=${PROJECT}&category=Steel`);
    expect(body.data.vendors.map((v: any) => v.vendorId)).toEqual([NEAR]);
  });

  it("matches by city when the site isn't pinned (plan Q5)", async () => {
    const { body } = await getVendors(`projectId=${UNPINNED}`);
    expect(body.data.matchedBy).toBe("city");
    expect(body.data.site.pinned).toBe(false);
    // all live, unblocked Nanded shops, whatever their radius, plus the connected Hingoli one
    expect(body.data.vendors.map((v: any) => v.shopName).sort()).toEqual(["Big Radius Depot", "Shree Cement Traders", "Small Radius Shop"]);
    expect(body.data.vendors.every((v: any) => v.distanceKm === null)).toBe(true);
  });

  it("asks to pin the site when there's no location or city (0,0 counts as none)", async () => {
    // with no connected shops there is nothing to show
    links.reset();
    const { status, body } = await getVendors(`projectId=${NOWHERE}`);
    expect(status).toBe(409);
    expect(body.code).toBe("needs_location");
  });

  it("lists connected shops for a site without a location", async () => {
    const { status, body } = await getVendors(`projectId=${NOWHERE}`);
    expect(status).toBe(200);
    expect(body.data.matchedBy).toBe("connected");
    expect(body.data.vendors.map((v: any) => v.shopName).sort()).toEqual(["Big Radius Depot", "Shree Cement Traders"]);
  });

  it("includes a connected shop even when the site is outside its delivery radius", async () => {
    links.insert({ vendorId: FAR_SMALL, clientId: COMPANY, status: "connected" });
    const { body } = await getVendors(`projectId=${PROJECT}`);
    const far = body.data.vendors.find((v: any) => v.vendorId === FAR_SMALL);
    expect(far).toMatchObject({ shopName: "Small Radius Shop", connection: "connected", distanceKm: 40 });
    // but never a suspended or blocked one
    links.insert({ vendorId: SUSPENDED, clientId: COMPANY, status: "connected" });
    const again = await getVendors(`projectId=${PROJECT}`);
    expect(again.body.data.vendors.map((v: any) => v.vendorId)).not.toContain(SUSPENDED);
  });
});

describe("product search", () => {
  beforeEach(() => {
    product(NEAR, { qtyOnHand: 0 }); // out of stock
    product(FAR_BIG, { price: { amount: 46000, gstRate: 28, inclGst: true } });
    product(NEAR, { masterSku: "STL-TMT-12", name: "TMT Bar 12 mm", category: "Steel", brand: "JSW", grade: "Fe 500D", unit: "kg", price: { amount: 6500, gstRate: 18, inclGst: false } });
    product(NEAR, { name: "Unpriced Cement", masterSku: "CEM-X", price: { amount: null, gstRate: 28, inclGst: false } });
    product(NEAR, { name: "Removed Cement", masterSku: "CEM-Y", isActive: false });
    product(FAR_SMALL, { name: "Too Far Cement", masterSku: "CEM-Z" });
    product(I_BLOCKED, { name: "Blocked Cement", masterSku: "CEM-B" });
  });

  it("finds orderable products of nearby shops, with GST prices and labels only, never ones with 0 stock", async () => {
    const { status, body } = await getProducts(`projectId=${PROJECT}&q=ultratech opc`);
    expect(status).toBe(200);
    // Shree's UltraTech has 0 stock: hidden until the shop adds some
    expect(body.data.products.map((p: any) => [p.shopName, p.availability, p.price.withGst])).toEqual([["Big Radius Depot", "available", 46000]]);
    expect(body.data.total).toBe(1);

    // Stock comes in: it's back for builders
    products.docs.find((p: any) => p.vendorId === NEAR && p.masterSku === "CEM-OPC53-ULT-50").status = "available";
    const again = await getProducts(`projectId=${PROJECT}&q=ultratech opc`);
    expect(again.body.data.products.map((p: any) => p.shopName)).toEqual(["Big Radius Depot", "Shree Cement Traders"]);
    // Q6: never the quantities
    const text = JSON.stringify(body);
    expect(text).not.toContain("qtyOnHand");
    expect(text).not.toContain("qtyReserved");
    // nor the shop's own purchase price
    expect(text).not.toContain("purchasePrice");
  });

  it("filters by category and by one shop", async () => {
    const steel = await getProducts(`projectId=${PROJECT}&category=Steel`);
    expect(steel.body.data.products.map((p: any) => p.name)).toEqual(["TMT Bar 12 mm"]);
    expect(steel.body.data.products[0].price.withGst).toBe(7670);

    const one = await getProducts(`projectId=${PROJECT}&vendorId=${FAR_BIG}`);
    expect(one.body.data.products.map((p: any) => p.vendorId)).toEqual([FAR_BIG]);
  });

  it("leaves out products of shops the builder isn't connected with", async () => {
    links.docs.find((l: any) => l.vendorId === NEAR && l.clientId === COMPANY).status = "requested";
    const { body } = await getProducts(`projectId=${PROJECT}`);
    expect(body.data.products.map((p: any) => p.shopName)).toEqual(["Big Radius Depot"]);
    const offers = await compare(`projectId=${PROJECT}&masterSku=cem-opc53-ult-50`);
    expect(offers.body.data.offers.map((o: any) => o.shopName)).toEqual(["Big Radius Depot"]);
  });

  it("refuses a shop that doesn't deliver here, and pages results", async () => {
    expect((await getProducts(`projectId=${PROJECT}&vendorId=${FAR_SMALL}`)).status).toBe(404);
    expect((await getProducts(`projectId=${PROJECT}&vendorId=${I_BLOCKED}`)).status).toBe(404);
    const page = await getProducts(`projectId=${PROJECT}&limit=1&page=2`);
    // 2 in stock (the 0-stock UltraTech is hidden), so page 2 of 1 has nothing
    expect(page.body.data).toMatchObject({ page: 2, limit: 1, total: 2, hasMore: false });
    expect(page.body.data.products).toHaveLength(1);
  });

  it("compares one item across shops that have it in stock, cheapest first", async () => {
    product(NEAR, { qtyOnHand: 100, price: { amount: 35000, gstRate: 28, inclGst: false } }); // ₹448 with GST
    const { status, body } = await compare(`projectId=${PROJECT}&masterSku=cem-opc53-ult-50`);
    expect(status).toBe(200);
    expect(body.data.offers.map((o: any) => [o.shopName, o.price.withGst, o.availability])).toEqual([
      ["Shree Cement Traders", 44800, "available"],
      ["Big Radius Depot", 46000, "available"],
    ]);
    expect(body.data).toMatchObject({ masterSku: "CEM-OPC53-ULT-50", lowest: 44800, highest: 46000, unit: "bags" });
  });

  it("needs a masterSku to compare", async () => {
    expect((await compare(`projectId=${PROJECT}`)).status).toBe(400);
  });
});

describe("access", () => {
  it("lets the company's staff search, and keeps other companies and vendors out", async () => {
    expect((await getVendors(`projectId=${PROJECT}`, STAFF)).status).toBe(200);
    expect((await getVendors(`projectId=${PROJECT}`, OTHER_ADMIN)).status).toBe(403);
    expect((await getProducts(`projectId=${PROJECT}`, SHOP_LOGIN)).status).toBe(403);
    expect((await getVendors(`projectId=nope`)).status).toBe(400);
    expect((await getVendors(`projectId=64b000000000000000000bff`)).status).toBe(404);
  });
});

describe("pinning the site", () => {
  it("saves the location, after which search uses distance", async () => {
    const res = await pin(UNPINNED, { latitude: SITE.lat, longitude: SITE.lng });
    expect(res.status).toBe(200);
    expect(projects.docs.find((p: any) => p._id === UNPINNED)).toMatchObject({ latitude: SITE.lat, longitude: SITE.lng });
    const { body } = await getVendors(`projectId=${UNPINNED}`);
    expect(body.data.matchedBy).toBe("distance");
  });

  it("checks the coordinates and who is asking", async () => {
    expect((await pin(UNPINNED, { latitude: 120, longitude: 77 })).status).toBe(400);
    expect((await pin(UNPINNED, { latitude: 0, longitude: 0 })).status).toBe(400);
    expect((await pin(UNPINNED, { latitude: "x" })).status).toBe(400);
    expect((await pin(UNPINNED, { latitude: 19, longitude: 77 }, OTHER_ADMIN)).status).toBe(403);
    expect((await pin(UNPINNED, { latitude: 19, longitude: 77 }, STAFF)).status).toBe(200);
    // only the two fields change
    expect((await pin(UNPINNED, { latitude: 19, longitude: 77, name: "Hacked", clientId: OTHER_COMPANY })).status).toBe(200);
    expect(projects.docs.find((p: any) => p._id === UNPINNED)).toMatchObject({ name: "Old Site", clientId: COMPANY });
  });
});

describe("cache", () => {
  it("serves repeat searches from Redis until something changes", async () => {
    mockRedis.on = true;
    product(NEAR);
    const first = await getProducts(`projectId=${PROJECT}`);
    expect(first.body.data.total).toBe(1);

    // A write that skips the model hooks: the cached answer is still served
    product(NEAR, { name: "New Cement", masterSku: "CEM-NEW" });
    expect((await getProducts(`projectId=${PROJECT}`)).body.data.total).toBe(1);

    // Any vendor, product or link write bumps the version (the model hooks call this)
    await marketplaceChanged();
    expect((await getProducts(`projectId=${PROJECT}`)).body.data.total).toBe(2);
  });

  it("hooks every kind of write on the vendor, product and link models", async () => {
    const hooks: [string, () => void][] = [];
    bumpMarketplaceOnWrite({ post: (name: string, fn: () => void) => hooks.push([name, fn]) } as any);
    expect(hooks.map(([name]) => name)).toEqual(
      expect.arrayContaining(["save", "insertMany", "bulkWrite", "findOneAndUpdate", "updateOne", "updateMany", "deleteOne"])
    );
    mockRedis.on = true;
    hooks.find(([name]) => name === "updateOne")![1]();
    await new Promise((r) => setImmediate(r));
    expect(mockRedis.store.get("marketplace:version")).toBe("1");

    // and the real models have them
    const { Vendor: RealVendor } = jest.requireActual("@/lib/models/Xsite/Vendor");
    expect((RealVendor.schema as any).s.hooks._posts.get("findOneAndUpdate")?.length).toBeGreaterThan(0);
    expect((jest.requireActual("@/lib/models/Xsite/VendorProduct").VendorProduct.schema as any).s.hooks._posts.get("bulkWrite")?.length).toBeGreaterThan(0);
  });

  it("works without Redis", async () => {
    product(NEAR);
    expect((await getProducts(`projectId=${PROJECT}`)).body.data.total).toBe(1);
    expect(mockRedis.gets).toBe(0);
  });
});

describe("priceWithGst", () => {
  it("adds GST to prices before GST and keeps inclusive prices", () => {
    expect(priceWithGst({ amount: 38000, gstRate: 28, inclGst: false })).toBe(48640);
    expect(priceWithGst({ amount: 46000, gstRate: 28, inclGst: true })).toBe(46000);
    expect(priceWithGst({ amount: 999, gstRate: 18, inclGst: false })).toBe(1179);
  });
});
