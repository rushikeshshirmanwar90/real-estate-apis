// Merged catalogue (Xsite list + shop-added products) with the Redis-backed cache.
// MongoDB is an in-memory map; Redis is a small fake that can be switched off.

/* eslint-disable @typescript-eslint/no-explicit-any -- mocks */
const redisStore = new Map<string, string>();
const redisState = { up: true };
const fakeClient = {
  get: async (k: string) => redisStore.get(k) ?? null,
  set: async (k: string, v: string) => (redisStore.set(k, v), "OK"),
  incr: async (k: string) => {
    const n = Number(redisStore.get(k) ?? 0) + 1;
    redisStore.set(k, String(n));
    return n;
  },
};

jest.mock("@/lib/db", () => ({ __esModule: true, default: jest.fn(async () => undefined) }));
jest.mock("@/lib/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock("@/lib/redis", () => ({
  get client() {
    return fakeClient;
  },
  safeRedisOperation: async (op: () => Promise<unknown>, fallback: unknown) => (redisState.up ? op() : fallback),
}));

import { Types } from "mongoose";
import { CatalogueItem } from "@/lib/models/Xsite/CatalogueItem";
import { StockMovement } from "@/lib/models/Xsite/StockMovement";
import { VendorProduct } from "@/lib/models/Xsite/VendorProduct";
import { installVendorMemory } from "@/test-utils/vendorMemory";
import { getCatalogue } from "./materialsCatalogue";
import {
  catalogueKey,
  findCatalogueItem,
  findMasterByKey,
  getFullCatalogue,
  linkCustomProduct,
  productTokens,
  resetCatalogueCacheForTests,
  resolveSubcategory,
  searchFullCatalogue,
} from "./catalogue";

const SHOP_A = { vendorId: new Types.ObjectId().toString(), loginUserId: "login-a" };
const SHOP_B = { vendorId: new Types.ObjectId().toString(), loginUserId: "login-b" };

let memory: ReturnType<typeof installVendorMemory>;
beforeAll(() => {
  memory = installVendorMemory(VendorProduct, StockMovement, CatalogueItem);
});
beforeEach(() => {
  memory.reset();
  redisStore.clear();
  redisState.up = true;
  resetCatalogueCacheForTests();
});

const product = (over: Record<string, unknown> = {}) => ({
  name: "Local Red Bricks",
  category: "Bricks & Blocks",
  subcategory: "Clay bricks",
  size: "9 inch",
  unit: "pieces" as const,
  price: { gstRate: 12 },
  ...over,
});

describe("matching", () => {
  it("treats word order, case, spacing and '50 kg' vs '50kg' as the same product", () => {
    expect(productTokens({ name: "OPC 53 Grade Cement (50 kg)" })).toEqual(productTokens({ name: "cement  opc 53 GRADE 50kg" }));
    expect(productTokens({ name: "Wire 1.5 sq mm" })).toEqual(productTokens({ name: "wire 1.5sqmm" }));
    expect(catalogueKey({ category: "Cement", unit: "bags", name: "A" })).not.toBe(catalogueKey({ category: "Cement", unit: "kg", name: "A" }));
  });

  it("finds every Xsite product when a shop types just its name", () => {
    const missed = getCatalogue()
      .items.filter((i) => findMasterByKey(catalogueKey({ category: i.category, unit: i.unit, name: i.name }))?.masterSku !== i.masterSku)
      .map((i) => i.masterSku);
    expect(missed).toEqual([]);
  });

  it("files a new product under a known subcategory, else Other", () => {
    expect(resolveSubcategory("Paints", "primers")).toBe("Primers");
    expect(resolveSubcategory("Paints", "Mystery coatings")).toBe("Other");
    expect(resolveSubcategory("Paints", undefined)).toBe("Other");
  });
});

describe("linkCustomProduct", () => {
  it("matches a product already in the Xsite list instead of adding a copy", async () => {
    const result = await linkCustomProduct(
      product({ name: "cement opc 53 grade 50kg", category: "Cement", unit: "bags", size: undefined, subcategory: undefined }),
      SHOP_A
    );
    expect(result).toMatchObject({ created: false, item: { masterSku: "CEM-OPC-53-GRADE-CEMENT-50-KG", source: "xsite" } });
    expect(memory.catalogueItems.size).toBe(0);
  });

  it("adds a new product to the catalogue for every shop, then links the next shop to it", async () => {
    const first = await linkCustomProduct(product(), SHOP_A);
    expect(first).toMatchObject({
      created: true,
      item: { name: "Local Red Bricks", category: "Bricks & Blocks", subcategory: "Clay bricks", unit: "pieces", gstRate: 12, source: "shops" },
    });
    expect(first.item.masterSku).toMatch(/^BRK-S-LOCAL-RED-BRICKS-9-INCH-[0-9A-F]{5}$/);

    // Another shop types it differently: same product
    const second = await linkCustomProduct(product({ name: "red bricks LOCAL", size: "9 Inch" }), SHOP_B);
    expect(second).toMatchObject({ created: false, item: { masterSku: first.item.masterSku } });
    expect(memory.catalogueItems.size).toBe(1);

    // ...and every shop now finds it in the catalogue
    expect(await findCatalogueItem(first.item.masterSku)).toMatchObject({ source: "shops" });
    const search = await searchFullCatalogue({ q: "local red bricks" });
    expect(search.items.map((i) => i.masterSku)).toContain(first.item.masterSku);
    expect(search.tree.find((c) => c.name === "Bricks & Blocks")?.subcategories.find((s) => s.name === "Clay bricks")?.count).toBe(6);
  });

  it("lets only one of two shops adding the same new product at once create it", async () => {
    const [a, b] = await Promise.all([linkCustomProduct(product(), SHOP_A), linkCustomProduct(product(), SHOP_B)]);
    expect(a.item.masterSku).toBe(b.item.masterSku);
    expect([a.created, b.created].filter(Boolean)).toHaveLength(1);
    expect(memory.catalogueItems.size).toBe(1);
  });

  it("doesn't re-add a product the super-admin hid, and keeps it out of browsing", async () => {
    const first = await linkCustomProduct(product(), SHOP_A);
    for (const item of memory.catalogueItems.values()) item.status = "hidden";
    resetCatalogueCacheForTests();

    const again = await linkCustomProduct(product(), SHOP_B);
    expect(again).toMatchObject({ created: false, item: { masterSku: first.item.masterSku } });
    expect(memory.catalogueItems.size).toBe(1);
    expect(await findCatalogueItem(first.item.masterSku)).toBeUndefined();
  });
});

describe("Redis cache", () => {
  it("lets every server see a new shop product at once through the version number", async () => {
    await getFullCatalogue(); // this server's copy, version "0"
    const before = (await getFullCatalogue()).items.length;

    // Another server adds a product: it writes MongoDB and bumps the version
    memory.catalogueItems.set("x1", {
      _id: "x1", masterSku: "CEM-S-OTHER-SERVER-ABCDE", normalizedKey: "k1", name: "Other Server Cement", category: "Cement",
      subcategory: "Other", unit: "bags", gstRate: 18, searchTokens: [], status: "active", createdByVendorId: SHOP_B.vendorId, createdAt: new Date(),
    });
    await fakeClient.incr("catalogue:shop-items:version");

    const after = await getFullCatalogue();
    expect(after.version).toBe("1");
    expect(after.items.length).toBe(before + 1);
    expect(after.bySku.get("CEM-S-OTHER-SERVER-ABCDE")?.source).toBe("shops");
  });

  it("serves the shop products from Redis without asking MongoDB again", async () => {
    await linkCustomProduct(product(), SHOP_A); // version 1
    await getFullCatalogue(); // loads from MongoDB, stores the list in Redis
    expect(redisStore.get("catalogue:shop-items:1")).toContain("Local Red Bricks");

    resetCatalogueCacheForTests(); // a fresh server
    const find = jest.spyOn(CatalogueItem, "find").mockImplementation((() => {
      throw new Error("MongoDB should not be asked");
    }) as any);
    try {
      expect((await getFullCatalogue()).items.some((i) => i.name === "Local Red Bricks")).toBe(true);
    } finally {
      find.mockRestore();
      memory = installVendorMemory(VendorProduct, StockMovement, CatalogueItem);
    }
  });

  it("keeps working without Redis, refreshing every 30 seconds", async () => {
    redisState.up = false;
    const now = jest.spyOn(Date, "now");
    try {
      now.mockReturnValue(1_000_000);
      const first = await getFullCatalogue();
      expect(first.version).toBe("local");

      await linkCustomProduct(product(), SHOP_A);
      // The server that added it sees it at once (its own copy was dropped)
      expect((await getFullCatalogue()).items.some((i) => i.name === "Local Red Bricks")).toBe(true);

      // A product added on another server shows up here within 30 seconds
      memory.catalogueItems.set("x2", {
        _id: "x2", masterSku: "CEM-S-LATER-ABCDE", normalizedKey: "k2", name: "Later Cement", category: "Cement",
        subcategory: "Other", unit: "bags", gstRate: 18, searchTokens: [], status: "active", createdByVendorId: SHOP_B.vendorId, createdAt: new Date(),
      });
      now.mockReturnValue(1_010_000);
      expect((await getFullCatalogue()).bySku.has("CEM-S-LATER-ABCDE")).toBe(false);
      now.mockReturnValue(1_040_001);
      expect((await getFullCatalogue()).bySku.has("CEM-S-LATER-ABCDE")).toBe(true);
    } finally {
      now.mockRestore();
    }
  });
});
