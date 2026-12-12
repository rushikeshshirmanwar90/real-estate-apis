// Vendor product API (plan step 9): real routes, real session checks, real model
// validation (status is computed by the schema); storage is an in-memory map.

/* eslint-disable @typescript-eslint/no-explicit-any -- in-memory Mongo mocks */
import { Types } from "mongoose";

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
jest.mock("@/lib/services/imageUpload", () => ({
  uploadImage: jest.fn(async () => ({ ok: true, image: { url: `https://res.cloudinary.com/x/${Math.random()}.jpg`, publicId: "p", bytes: 10 } })),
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
      chain({ "a@shop.in": { _id: VENDOR_A, status: "active" }, "b@shop.in": { _id: VENDOR_B, status: "setup" } }[email as string] ?? null),
  },
}));
jest.mock("@/lib/models/users/Staff", () => ({
  Staff: { findOne: () => chain({ _id: "64b000000000000000000d01", role: "site-engineer", clients: [] }) },
}));

import { VendorProduct } from "@/lib/models/Xsite/VendorProduct";
import { StockMovement } from "@/lib/models/Xsite/StockMovement";
import { signUserToken } from "@/lib/auth/session";
import { GET as listProducts, POST as createProduct } from "./route";
import { POST as addFromCatalogue } from "./from-catalogue/route";
import { DELETE as deleteProduct, GET as getProduct, PATCH as patchProduct } from "./[id]/route";
import { DELETE as deleteImage, POST as addImage } from "./[id]/images/route";
import { GET as browseCatalogue } from "../catalogue/route";

// ── In-memory collections ───────────────────────────────────────────────────
const products = new Map<string, any>();
const movements: any[] = [];

const plain = (v: any) => JSON.parse(JSON.stringify(v));
const get = (obj: any, path: string) => path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj);
const same = (a: any, b: any) => String(a) === String(b);

const matches = (doc: any, filter: any): boolean =>
  Object.entries(filter).every(([key, cond]: [string, any]) => {
    if (key === "$or") return cond.some((f: any) => matches(doc, f));
    if (key === "$and") return cond.every((f: any) => matches(doc, f));
    // "images.url" matches any element of the array
    if (key === "images.url") return (doc.images ?? []).some((i: any) => i.url === cond);
    const value = get(doc, key);
    if (cond && typeof cond === "object" && !(cond instanceof Types.ObjectId)) {
      if ("$in" in cond) return cond.$in.some((c: any) => same(c, value));
      if ("$exists" in cond) return (value !== undefined) === cond.$exists;
      if ("$lte" in cond) return (value ?? 0) <= cond.$lte;
      if ("$ne" in cond) return !same(value, cond.$ne);
      if ("$regex" in cond) {
        const rx = new RegExp(cond.$regex, cond.$options);
        return Array.isArray(value) ? value.some((v) => rx.test(v)) : typeof value === "string" && rx.test(value);
      }
    }
    return same(value, cond);
  });

const query = (rows: any[]) => {
  let result = rows;
  const q: any = {
    select: () => q,
    sort: (s: Record<string, number>) => {
      result = [...result].sort((a, b) => {
        for (const [k, dir] of Object.entries(s)) {
          const c = String(a[k] ?? "").localeCompare(String(b[k] ?? ""));
          if (c) return c * dir;
        }
        return 0;
      });
      return q;
    },
    skip: (n: number) => ((result = result.slice(n)), q),
    limit: (n: number) => ((result = result.slice(0, n)), q),
    lean: async () => plain(result),
  };
  return q;
};
const one = (row: any) => ({
  select: () => one(row),
  lean: async () => (row ? plain(row) : null),
  then: (res: any, rej: any) => Promise.resolve(row ? VendorProduct.hydrate(plain(row)) : null).then(res, rej),
});

const store = async (doc: any) => {
  await doc.validate();
  const obj = doc.toObject();
  const clash = [...products.values()].find(
    (p) => p.masterSku && p.masterSku === obj.masterSku && same(p.vendorId, obj.vendorId) && !same(p._id, obj._id)
  );
  if (clash) throw Object.assign(new Error("E11000 duplicate key"), { code: 11000 });
  products.set(String(obj._id), obj);
};

beforeAll(() => {
  jest.spyOn(VendorProduct, "find").mockImplementation(((f: any) => query([...products.values()].filter((p) => matches(p, f)))) as any);
  jest.spyOn(VendorProduct, "findOne").mockImplementation(((f: any) => one([...products.values()].find((p) => matches(p, f)) ?? null)) as any);
  jest.spyOn(VendorProduct, "countDocuments").mockImplementation((async (f: any) => [...products.values()].filter((p) => matches(p, f)).length) as any);
  jest.spyOn(VendorProduct, "exists").mockImplementation((async (f: any) => ([...products.values()].some((p) => matches(p, f)) ? { _id: "x" } : null)) as any);
  jest.spyOn(VendorProduct, "aggregate").mockImplementation((async (pipeline: any[]) => {
    const m = pipeline[0].$match;
    const groups = new Map<string, any>();
    for (const p of products.values()) {
      if (!same(p.vendorId, m.vendorId) || p.isActive !== m.isActive) continue;
      const key = `${p.category}|${p.status}`;
      const g = groups.get(key) ?? { _id: { category: p.category, status: p.status }, n: 0 };
      g.n++;
      groups.set(key, g);
    }
    return [...groups.values()];
  }) as any);
  jest.spyOn(VendorProduct, "create").mockImplementation((async (docs: any[]) => {
    const created = docs.map((d) => new VendorProduct(d));
    for (const d of created) await store(d);
    return created;
  }) as any);
  jest.spyOn(VendorProduct, "insertMany").mockImplementation((async (docs: any[]) => {
    const created = docs.map((d) => new VendorProduct(d));
    for (const d of created) await store(d);
    return created;
  }) as any);
  jest.spyOn(VendorProduct, "updateOne").mockImplementation((async (f: any, u: any) => {
    const p = [...products.values()].find((x) => matches(x, f));
    if (!p) return { modifiedCount: 0 };
    Object.assign(p, u.$set);
    return { modifiedCount: 1 };
  }) as any);
  jest.spyOn(VendorProduct, "updateMany").mockImplementation((async (f: any, u: any) => {
    const hits = [...products.values()].filter((x) => matches(x, f));
    hits.forEach((p) => Object.assign(p, u.$set));
    return { modifiedCount: hits.length };
  }) as any);
  jest.spyOn(VendorProduct, "findOneAndUpdate").mockImplementation(((f: any, u: any) => {
    const p = [...products.values()].find((x) => matches(x, f));
    if (p && u.$push) p.images = [...(p.images ?? []), u.$push.images];
    if (p && u.$pull) p.images = (p.images ?? []).filter((i: any) => i.url !== u.$pull.images.url);
    return one(p ?? null);
  }) as any);
  jest.spyOn(VendorProduct.prototype, "save").mockImplementation(async function (this: any) {
    await store(this);
    return this;
  });
  jest.spyOn(StockMovement, "create").mockImplementation((async (docs: any[]) => {
    const created = docs.map((d) => new StockMovement(d));
    for (const d of created) {
      await d.validate();
      movements.push(d.toObject());
    }
    return created;
  }) as any);
});

beforeEach(() => {
  process.env.JWT_SECRET = "test-jwt-secret";
  products.clear();
  movements.length = 0;
});

// ── Helpers ─────────────────────────────────────────────────────────────────
const token = (login: string) => signUserToken({ _id: login, tokenVersion: 0 });
type Handler = (req: any, ctx?: any) => Promise<Response>;
const call = async (handler: Handler, opts: { url?: string; method?: string; body?: unknown; login?: string; id?: string; form?: FormData } = {}) => {
  const headers: Record<string, string> = { authorization: `Bearer ${token(opts.login ?? VENDOR_A_LOGIN)}` };
  let body: BodyInit | undefined;
  if (opts.form) body = opts.form;
  else if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  const res = await handler(new Request(opts.url ?? "http://localhost/api/vendor/products", { method: opts.method ?? (body ? "POST" : "GET"), headers, body }), {
    params: Promise.resolve({ id: opts.id ?? "" }),
  });
  return { status: res.status, body: (await res.json()) as any };
};

const TMT12 = "STL-TMT-BAR-12-MM-FE-500D";
const ULTRA53 = "CEM-ULTRATECH-OPC-53-CEMENT-50-KG";

// ── Tests ───────────────────────────────────────────────────────────────────
describe("access", () => {
  it("is closed to anyone who isn't a vendor", async () => {
    for (const handler of [listProducts, browseCatalogue] as Handler[]) {
      expect((await call(handler, { login: STAFF_LOGIN })).status).toBe(403);
    }
    expect((await call(createProduct, { login: STAFF_LOGIN, body: { masterSku: TMT12 } })).status).toBe(403);
    const res = await listProducts(new Request("http://localhost/api/vendor/products") as unknown as Parameters<typeof listProducts>[0]);
    expect(res.status).toBe(401);
  });

  it("keeps each shop's products to itself", async () => {
    const created = await call(createProduct, { body: { masterSku: TMT12 } });
    const id = created.body.data.product._id;

    expect((await call(listProducts, { login: VENDOR_B_LOGIN })).body.data.products).toEqual([]);
    expect((await call(getProduct, { login: VENDOR_B_LOGIN, id })).status).toBe(404);
    expect((await call(patchProduct, { login: VENDOR_B_LOGIN, id, method: "PATCH", body: { reorderLevel: 1 } })).status).toBe(404);
    expect((await call(deleteProduct, { login: VENDOR_B_LOGIN, id, method: "DELETE" })).status).toBe(404);
    expect(products.get(id).isActive).toBe(true);
  });
});

describe("POST /api/vendor/products", () => {
  it("adds a catalogue product at zero stock, unpriced, out of stock", async () => {
    const { status, body } = await call(createProduct, { body: { masterSku: ULTRA53.toLowerCase() } });
    expect(status).toBe(201);
    expect(body.data.product).toMatchObject({
      masterSku: ULTRA53,
      fromCatalogue: true,
      name: "UltraTech OPC 53 Cement (50 kg)",
      unit: "bags",
      qtyOnHand: 0,
      status: "out",
      price: { amount: null, gstRate: 18 },
    });
    expect(movements).toHaveLength(0);
  });

  it("records opening stock as an inward movement and works out the status", async () => {
    const { body } = await call(createProduct, { body: { masterSku: ULTRA53, openingStock: 300, reorderLevel: 100, price: { amount: 41000 } } });
    expect(body.data.product).toMatchObject({ qtyOnHand: 300, status: "available", priceWithGst: 48380 });
    expect(movements).toEqual([
      expect.objectContaining({ type: "inward", qty: 300, onHandChange: 300, balanceAfter: 300, note: "Opening stock", byUserId: VENDOR_A_LOGIN }),
    ]);
  });

  it("refuses the same catalogue product twice, and brings back one that was removed", async () => {
    const first = await call(createProduct, { body: { masterSku: TMT12 } });
    expect((await call(createProduct, { body: { masterSku: TMT12 } })).status).toBe(409);

    await call(deleteProduct, { id: first.body.data.product._id, method: "DELETE" });
    const back = await call(createProduct, { body: { masterSku: TMT12, openingStock: 1000 } });
    expect(back.status).toBe(200);
    expect(back.body.data).toMatchObject({ restored: true, product: { _id: first.body.data.product._id, qtyOnHand: 1000 } });
    expect(movements).toHaveLength(1);
  });

  it("adds a custom product and refuses a duplicate name", async () => {
    const body = { name: "Local Red Bricks", category: "Bricks & Blocks", unit: "pieces", price: { amount: 800, gstRate: 12 } };
    const { status, body: res } = await call(createProduct, { body });
    expect(status).toBe(201);
    expect(res.data.product).toMatchObject({ fromCatalogue: false, masterSku: null, name: "Local Red Bricks" });
    expect((await call(createProduct, { body: { ...body, name: "local red bricks" } })).body).toMatchObject({ field: "name" });
  });

  it("explains what is wrong", async () => {
    expect((await call(createProduct, { body: { masterSku: "NOT-A-SKU" } })).status).toBe(404);
    expect((await call(createProduct, { body: { masterSku: TMT12, name: "Cheap steel" } })).body.field).toBe("name");
    expect((await call(createProduct, { body: { masterSku: TMT12, qtyOnHand: 5 } })).body.field).toBe("stock");
    expect((await call(createProduct, { body: { name: "Sand", category: "Aggregates", unit: "nos" } })).body.field).toBe("unit");
  });
});

describe("POST /api/vendor/products/from-catalogue", () => {
  const url = "http://localhost/api/vendor/products/from-catalogue";

  it("adds many at once, skipping ones already added and reporting unknown SKUs", async () => {
    await call(createProduct, { body: { masterSku: TMT12 } });
    const { status, body } = await call(addFromCatalogue, { url, body: { masterSkus: [TMT12, ULTRA53, "AGG-RIVER-SAND", "BAD-SKU", ULTRA53] } });
    expect(status).toBe(201);
    expect(body.data).toEqual({ added: 2, restored: 0, alreadyAdded: [TMT12], unknown: ["BAD-SKU"] });
    expect([...products.values()].every((p) => p.qtyOnHand === 0 && p.status === "out")).toBe(true);
  });

  it("limits the batch and needs at least one product", async () => {
    expect((await call(addFromCatalogue, { url, body: { masterSkus: [] } })).status).toBe(400);
    expect((await call(addFromCatalogue, { url, body: { masterSkus: Array(201).fill(TMT12) } })).status).toBe(400);
  });
});

describe("GET /api/vendor/products and the catalogue", () => {
  beforeEach(async () => {
    await call(createProduct, { body: { masterSku: TMT12, openingStock: 2000, reorderLevel: 500 } });
    await call(createProduct, { body: { masterSku: ULTRA53, openingStock: 40, reorderLevel: 50 } });
    await call(createProduct, { body: { masterSku: "AGG-RIVER-SAND" } });
  });

  it("lists the shop's products with counts by status and category", async () => {
    const { body } = await call(listProducts);
    expect(body.data.total).toBe(3);
    expect(body.data.counts).toEqual({ total: 3, available: 1, low: 1, out: 1 });
    expect(body.data.categories.map((c: any) => c.category)).toEqual(["Cement", "Aggregates", "Steel"]);
  });

  it("filters by status and searches by any word, including local words", async () => {
    const low = await call(listProducts, { url: "http://localhost/api/vendor/products?status=low" });
    expect(low.body.data.products.map((p: any) => p.masterSku)).toEqual([ULTRA53]);
    const saria = await call(listProducts, { url: "http://localhost/api/vendor/products?q=saria%2012" });
    expect(saria.body.data.products.map((p: any) => p.masterSku)).toEqual([TMT12]);
  });

  it("marks catalogue items the shop already has", async () => {
    const { body } = await call(browseCatalogue, { url: "http://localhost/api/vendor/catalogue?q=12%20mm%20fe%20500d%20tmt" });
    const generic = body.data.items.find((i: any) => i.masterSku === TMT12);
    expect(generic.added).toBe(true);
    expect(body.data.items.filter((i: any) => i.added)).toHaveLength(1);
    expect(body.data.categories).toHaveLength(14);
  });
});

describe("PATCH and DELETE /api/vendor/products/[id]", () => {
  let id = "";
  beforeEach(async () => {
    id = (await call(createProduct, { body: { masterSku: ULTRA53, openingStock: 100, reorderLevel: 50 } })).body.data.product._id;
  });

  it("updates price and low-stock level, and the status follows", async () => {
    const { status, body } = await call(patchProduct, { id, method: "PATCH", body: { price: { amount: 41500, gstRate: 18 }, reorderLevel: 100 } });
    expect(status).toBe(200);
    expect(body.data).toMatchObject({ price: { amount: 41500 }, reorderLevel: 100, status: "low" });
  });

  it("won't let a catalogue product be renamed or its stock be set", async () => {
    expect((await call(patchProduct, { id, method: "PATCH", body: { name: "Other" } })).body.field).toBe("name");
    expect((await call(patchProduct, { id, method: "PATCH", body: { qtyOnHand: 1 } })).body.field).toBe("stock");
    expect(products.get(id).qtyOnHand).toBe(100);
  });

  it("removes a product, but not while stock is reserved for orders", async () => {
    products.get(id).qtyReserved = 10;
    expect((await call(deleteProduct, { id, method: "DELETE" })).status).toBe(409);
    products.get(id).qtyReserved = 0;
    expect((await call(deleteProduct, { id, method: "DELETE" })).status).toBe(200);
    expect(products.get(id).isActive).toBe(false);
    expect((await call(listProducts)).body.data.total).toBe(0);
  });

  it("adds and removes photos, up to six", async () => {
    const form = () => {
      const f = new FormData();
      f.append("file", new Blob([new Uint8Array([1, 2, 3])], { type: "image/jpeg" }), "p.jpg");
      return f;
    };
    const added = await call(addImage, { id, form: form() });
    expect(added.status).toBe(201);
    const url = added.body.data.images[0].url;

    for (let i = 0; i < 5; i++) await call(addImage, { id, form: form() });
    expect((await call(addImage, { id, form: form() })).status).toBe(409);

    const removed = await call(deleteImage, { id, method: "DELETE", url: `http://localhost/x?url=${encodeURIComponent(url)}` });
    expect(removed.body.data.images).toHaveLength(5);

    const svg = new FormData();
    svg.append("file", new Blob(["<svg/>"], { type: "image/svg+xml" }), "x.svg");
    expect((await call(addImage, { id, form: svg })).status).toBe(415);
  });
});
