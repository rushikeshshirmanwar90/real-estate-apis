// Super-admin control of shop-added catalogue products (decision 12 Dec 2026).
// Real routes, sessions and models; in-memory storage; Redis off.

/* eslint-disable @typescript-eslint/no-explicit-any -- mocks */
const VENDOR_LOGIN = "64b000000000000000000a03";
const SHOP_A = "64b000000000000000000fa1";
const SHOP_B = "64b000000000000000000fb1";
const chain = (value: unknown) => ({ select: () => chain(value), lean: async () => value });

jest.mock("@/lib/db", () => ({ __esModule: true, default: jest.fn(async () => undefined) }));
jest.mock("@/lib/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock("@/lib/redis", () => ({ client: null, safeRedisOperation: async (_op: unknown, fallback: unknown) => fallback }));
jest.mock("@/lib/models/Xsite/LoginUsers", () => ({
  LoginUser: {
    findById: (id: string) => chain(id === VENDOR_LOGIN ? { _id: VENDOR_LOGIN, email: "a@shop.in", userType: "vendor", tokenVersion: 0 } : null),
  },
}));
jest.mock("@/lib/models/Xsite/Vendor", () => ({
  Vendor: {
    findOne: () => chain({ _id: "64b000000000000000000fa1", status: "active" }),
    find: () => chain([{ _id: "64b000000000000000000fa1", shopName: "Shree Traders" }]),
  },
}));

import { CatalogueItem } from "@/lib/models/Xsite/CatalogueItem";
import { StockMovement } from "@/lib/models/Xsite/StockMovement";
import { VendorProduct } from "@/lib/models/Xsite/VendorProduct";
import { signSuperAdminToken, signUserToken } from "@/lib/auth/session";
import { findCatalogueItem, linkCustomProduct, resetCatalogueCacheForTests } from "@/lib/services/catalogue";
import { installVendorMemory } from "@/test-utils/vendorMemory";
import { GET as list } from "./route";
import { PATCH as patch } from "./[sku]/route";

let memory: ReturnType<typeof installVendorMemory>;
beforeAll(() => {
  memory = installVendorMemory(VendorProduct, StockMovement, CatalogueItem);
});

let sku = "";
beforeEach(async () => {
  process.env.JWT_SECRET = "test-jwt-secret";
  process.env.SUPER_ADMIN_EMAIL = "owner@xsite.tech";
  memory.reset();
  resetCatalogueCacheForTests();
  const link = await linkCustomProduct(
    { name: "Lcoal Red Brick", category: "Bricks & Blocks", subcategory: "Clay bricks", size: "9 inch", unit: "pieces", price: { gstRate: 12 } },
    { vendorId: SHOP_A }
  );
  sku = link.item.masterSku;
  // Two shops sell it
  await VendorProduct.create([
    { vendorId: SHOP_A, masterSku: sku, name: "Lcoal Red Brick", category: "Bricks & Blocks", subcategory: "Clay bricks", size: "9 inch", unit: "pieces" },
    { vendorId: SHOP_B, masterSku: sku, name: "Lcoal Red Brick", category: "Bricks & Blocks", subcategory: "Clay bricks", size: "9 inch", unit: "pieces" },
  ]);
});

const superToken = () => signSuperAdminToken("owner@xsite.tech");
const call = async (handler: any, opts: { url?: string; body?: unknown; token?: string; sku?: string } = {}) => {
  const res = await handler(
    new Request(opts.url ?? "http://localhost/api/super-admin/catalogue", {
      method: opts.body === undefined ? "GET" : "PATCH",
      headers: { authorization: `Bearer ${opts.token ?? superToken()}`, "content-type": "application/json" },
      ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
    }),
    { params: Promise.resolve({ sku: opts.sku ?? sku }) }
  );
  return { status: res.status, body: (await res.json()) as any };
};

describe("GET /api/super-admin/catalogue", () => {
  it("lists shop-added products with the shop that added them and how many sell them", async () => {
    const { status, body } = await call(list);
    expect(status).toBe(200);
    expect(body.data.total).toBe(1);
    expect(body.data.items[0]).toMatchObject({ masterSku: sku, name: "Lcoal Red Brick", status: "active", createdByShop: "Shree Traders", shopsSelling: 2 });
  });

  it("is for the super-admin only", async () => {
    expect((await call(list, { token: signUserToken({ _id: VENDOR_LOGIN, tokenVersion: 0 }) })).status).toBe(403);
    expect((await call(list, { token: "junk" })).status).toBe(401);
  });
});

describe("PATCH /api/super-admin/catalogue/[sku]", () => {
  it("corrects a name and every shop selling it shows the correction", async () => {
    const { status, body } = await call(patch, { body: { name: "Local Red Brick", subcategory: "wire-cut" } });
    expect(status).toBe(200);
    expect(body.data).toMatchObject({ name: "Local Red Brick", subcategory: "Other" });
    expect([...memory.products.values()].map((p) => p.name)).toEqual(["Local Red Brick", "Local Red Brick"]);
    expect((await findCatalogueItem(sku))?.name).toBe("Local Red Brick"); // the cache was refreshed
  });

  it("hides a product from the catalogue without touching shops that sell it, and shows it again", async () => {
    expect((await call(patch, { body: { action: "hide" } })).body.data.status).toBe("hidden");
    expect(await findCatalogueItem(sku)).toBeUndefined();
    expect([...memory.products.values()].every((p) => p.isActive)).toBe(true);
    expect((await call(patch, { body: { action: "show" } })).body.data.status).toBe("active");
    expect(await findCatalogueItem(sku)).toBeDefined();
  });

  it("refuses a correction that makes it a copy of an Xsite product, or changes the unit", async () => {
    const copy = await call(patch, { body: { name: "Red Clay Brick (First Class)", size: "230x110x75 mm" } });
    expect(copy.status).toBe(409);
    expect(copy.body.message).toMatch(/Xsite catalogue product/);
    expect((await call(patch, { body: { unit: "kg" } })).body).toMatchObject({ field: "unit" });
    expect((await call(patch, { body: { gstRate: 7 } })).body).toMatchObject({ field: "gstRate" });
  });

  it("answers 404 for an unknown product", async () => {
    expect((await call(patch, { sku: "NOPE", body: { action: "hide" } })).status).toBe(404);
  });
});
