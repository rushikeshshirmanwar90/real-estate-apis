/* eslint-disable @typescript-eslint/no-explicit-any -- in-memory Mongo mocks */
// Vendor product and stock routes (plan steps 9 and 10) with the real session
// checks, real input checks and real stock service. Only the database is replaced:
// LoginUser/Vendor/Staff by small lookups, VendorProduct and StockMovement by
// in-memory collections that run the real update pipelines.

const mockLogins: Record<string, any> = {};
const mockVendors: Record<string, any> = {};

jest.mock("@/lib/db", () => ({ __esModule: true, default: jest.fn(async () => undefined) }));
jest.mock("@/lib/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock("@/lib/utils/transaction-helper", () => ({
  withOptionalTransaction: (op: (s?: unknown) => Promise<unknown>) => op(undefined),
}));
jest.mock("@/lib/services/imageUpload", () => ({
  uploadImage: jest.fn(async () => ({ ok: true, image: { url: "https://res.cloudinary.com/x/p.jpg", publicId: "vendor-products/p", bytes: 10 } })),
}));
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
    DEFAULT_DELIVERY_RADIUS_KM: 15,
    Vendor: {
      findOne: ({ email }: any) => q(Object.values(mockVendors).find((v: any) => v.email === email) ?? null),
      findById: (id: string) => q(mockVendors[String(id)] ?? null),
    },
  };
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
  const toDoc = (d: any) => {
    const doc = new actual.VendorProduct(d);
    doc.status = actual.computeStatus(doc); // the pre("validate") hook on a real save
    const err = doc.validateSync();
    if (err) throw err;
    return JSON.parse(JSON.stringify(doc.toObject()));
  };
  const uniqueBy = (d: any) => (typeof d.masterSku === "string" ? `${d.vendorId}|${d.masterSku}` : null);
  return { ...actual, VendorProduct: memoryCollection({ defaults: toDoc, uniqueBy }) };
});
jest.mock("@/lib/models/Xsite/StockMovement", () => {
  const actual = jest.requireActual("@/lib/models/Xsite/StockMovement");
  const { memoryCollection } = jest.requireActual("@/lib/testing/memoryMongo");
  const toDoc = (d: any) => JSON.parse(JSON.stringify(new actual.StockMovement(d).toObject()));
  return { ...actual, StockMovement: memoryCollection({ defaults: toDoc }) };
});

import { NextRequest } from "next/server";
import { signUserToken } from "@/lib/auth/session";
import { VendorProduct } from "@/lib/models/Xsite/VendorProduct";
import { StockMovement } from "@/lib/models/Xsite/StockMovement";
import * as list from "./route";
import * as one from "./[id]/route";
import * as images from "./[id]/images/route";
import * as adjust from "../stock/adjust/route";
import * as history from "../stock/movements/route";
import * as importCsv from "./import/route";
import * as importMaster from "./import-master/route";
import * as masterItems from "../master-items/route";

const products = VendorProduct as any;
const movements = StockMovement as any;

const VENDOR_A = "64b000000000000000000f01";
const VENDOR_B = "64b000000000000000000f02";
const LOGIN_A = "64b000000000000000000003";
const LOGIN_B = "64b000000000000000000004";
const LOGIN_SUSPENDED = "64b000000000000000000005";
const LOGIN_ADMIN = "64b000000000000000000006";

const token = (loginId: string) => signUserToken({ _id: loginId, tokenVersion: 0 });

const request = (method: string, path: string, opts: { body?: unknown; login?: string; form?: FormData } = {}) => {
  const headers: Record<string, string> = { authorization: `Bearer ${token(opts.login ?? LOGIN_A)}` };
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  return new NextRequest(`http://localhost${path}`, {
    method,
    headers,
    body: opts.form ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body)),
  });
};

const json = async (res: Response) => ({ status: res.status, body: (await res.json()) as any });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

const addProduct = async (body: Record<string, unknown>, login = LOGIN_A) =>
  json(await list.POST(request("POST", "/api/vendor/products", { body, login })));

const cement = { name: "OPC 53 Grade Cement (50 kg)", category: "Cement", unit: "bags", reorderLevel: 20, searchTokens: "siment bori" };
const tmt = { name: "TMT Bar Fe 500D 12 mm", category: "Steel", unit: "kg", brand: "Tata Tiscon", searchTokens: ["saria"] };

beforeEach(() => {
  process.env.JWT_SECRET = "test-jwt-secret";
  products.reset();
  movements.reset();
  const login = (id: string, email: string, userType = "vendor") => (mockLogins[id] = { _id: id, email, userType, tokenVersion: 0 });
  login(LOGIN_A, "a@shop.in");
  login(LOGIN_B, "b@shop.in");
  login(LOGIN_SUSPENDED, "s@shop.in");
  login(LOGIN_ADMIN, "admin@builder.in", "admin");
  mockVendors[VENDOR_A] = { _id: VENDOR_A, email: "a@shop.in", status: "setup", categories: ["Cement"] };
  mockVendors[VENDOR_B] = { _id: VENDOR_B, email: "b@shop.in", status: "active" };
  mockVendors["64b000000000000000000f03"] = { _id: "64b000000000000000000f03", email: "s@shop.in", status: "suspended" };
});

describe("who can use the vendor product routes", () => {
  it("refuses builders and suspended vendors", async () => {
    expect((await json(await list.GET(request("GET", "/api/vendor/products", { login: LOGIN_ADMIN })))).status).toBe(403);
    expect((await json(await list.GET(request("GET", "/api/vendor/products", { login: LOGIN_SUSPENDED })))).status).toBe(403);
    expect((await addProduct(cement, LOGIN_ADMIN)).status).toBe(403);
  });

  it("lets a vendor still in setup build their list (D3)", async () => {
    expect((await addProduct(cement)).status).toBe(201);
  });

  it("refuses a request without a token", async () => {
    const res = await list.GET(new NextRequest("http://localhost/api/vendor/products"));
    expect(res.status).toBe(401);
  });
});

describe("POST /api/vendor/products", () => {
  it("creates a product, works out status and records opening stock", async () => {
    const { status, body } = await addProduct({ ...cement, qtyOnHand: 15, price: { amount: 38000, gstRate: 28 } });
    expect(status).toBe(201);
    expect(body.data).toMatchObject({
      name: cement.name,
      unit: "bags",
      qtyOnHand: 15,
      qtyFree: 15,
      status: "low",
      price: { amount: 38000, gstRate: 28, inclGst: false },
      searchTokens: ["siment", "bori"],
    });
    expect(movements.docs).toEqual([expect.objectContaining({ type: "inward", qty: 15, balanceAfter: 15 })]);
  });

  it("names the wrong field", async () => {
    const { status, body } = await addProduct({ ...cement, unit: "furlong" });
    expect(status).toBe(400);
    expect(body.field).toBe("unit");
    expect((await addProduct({ ...cement, qtyOnHand: -3 })).body.field).toBe("qtyOnHand");
  });

  it("never trusts status or reserved stock sent by the app", async () => {
    const { body } = await addProduct({ ...cement, qtyOnHand: 0, status: "available", qtyReserved: 50 });
    expect(body.data).toMatchObject({ status: "out", qtyReserved: 0 });
  });

  it("allows one row per master item, and brings back a deleted one", async () => {
    const first = await addProduct({ ...cement, masterSku: "CEM-OPC-53", qtyOnHand: 5 });
    expect(first.status).toBe(201);
    const again = await addProduct({ ...cement, masterSku: "cem-opc-53" });
    expect(again.status).toBe(409);
    expect(again.body.field).toBe("masterSku");

    // Another vendor may stock the same master item
    expect((await addProduct({ ...cement, masterSku: "CEM-OPC-53" }, LOGIN_B)).status).toBe(201);

    await one.DELETE(request("DELETE", `/api/vendor/products/${first.body.data._id}`), ctx(first.body.data._id));
    const back = await addProduct({ ...cement, masterSku: "CEM-OPC-53", qtyOnHand: 10, brand: "UltraTech" });
    expect(back.status).toBe(201);
    expect(back.body.data).toMatchObject({ _id: first.body.data._id, qtyOnHand: 15, brand: "UltraTech", isActive: true });
  });
});

describe("GET /api/vendor/products", () => {
  beforeEach(async () => {
    await addProduct({ ...cement, qtyOnHand: 100 });
    await addProduct({ ...tmt, qtyOnHand: 0 });
    await addProduct({ name: "PPC Cement (50 kg)", category: "Cement", unit: "bags", reorderLevel: 10, qtyOnHand: 5 });
    await addProduct({ name: "Vendor B cement", category: "Cement", unit: "bags" }, LOGIN_B);
  });

  const get = async (qs = "", login = LOGIN_A) => (await json(await list.GET(request("GET", `/api/vendor/products${qs}`, { login })))).body.data;

  it("lists only the calling vendor's products, by name, with category counts", async () => {
    const data = await get();
    expect(data.products.map((p: any) => p.name)).toEqual(["OPC 53 Grade Cement (50 kg)", "PPC Cement (50 kg)", "TMT Bar Fe 500D 12 mm"]);
    expect(data.total).toBe(3);
    expect(data.counts).toEqual({ Cement: { available: 1, low: 1, out: 0 }, Steel: { available: 0, low: 0, out: 1 } });
  });

  it("searches name, brand, size and local words", async () => {
    expect((await get("?q=12%20mm%20tmt")).products.map((p: any) => p.name)).toEqual(["TMT Bar Fe 500D 12 mm"]);
    expect((await get("?q=saria")).total).toBe(1);
    expect((await get("?q=tata")).total).toBe(1);
    expect((await get("?q=siment")).products[0].name).toBe(cement.name);
    expect((await get("?q=(.*")).total).toBe(0); // regex characters are plain text
  });

  it("filters by category and status, and pages", async () => {
    expect((await get("?category=Cement")).total).toBe(2);
    expect((await get("?status=out")).products.map((p: any) => p.name)).toEqual(["TMT Bar Fe 500D 12 mm"]);
    // The Stock tab's main list: 0-stock products are left out (they're under Out of stock)
    const inStock = await get("?status=in_stock");
    expect(inStock.products.map((p: any) => p.name)).toEqual(["OPC 53 Grade Cement (50 kg)", "PPC Cement (50 kg)"]);
    expect(inStock.total).toBe(2);
    // counts still cover every product, for the tab badges
    expect(inStock.counts.Steel).toEqual({ available: 0, low: 0, out: 1 });
    const page2 = await get("?limit=2&page=2");
    expect(page2.products).toHaveLength(1);
    expect(page2.hasMore).toBe(false);
    expect((await json(await list.GET(request("GET", "/api/vendor/products?status=lots")))).status).toBe(400);
  });

  it("hides deleted products", async () => {
    const id = (await get("?q=ppc")).products[0]._id;
    await one.DELETE(request("DELETE", `/api/vendor/products/${id}`), ctx(id));
    expect((await get()).total).toBe(2);
  });
});

describe("/api/vendor/products/[id]", () => {
  let mine: string;
  let theirs: string;
  beforeEach(async () => {
    mine = (await addProduct({ ...cement, qtyOnHand: 30, brand: "ACC" })).body.data._id;
    theirs = (await addProduct({ ...cement, qtyOnHand: 30 }, LOGIN_B)).body.data._id;
  });

  it("answers 404 for another vendor's product, so ids can't be probed", async () => {
    expect((await one.GET(request("GET", `/api/vendor/products/${theirs}`), ctx(theirs))).status).toBe(404);
    expect((await one.PATCH(request("PATCH", "/x", { body: { name: "Mine" } }), ctx(theirs))).status).toBe(404);
    expect((await one.DELETE(request("DELETE", "/x"), ctx(theirs))).status).toBe(404);
    expect((await one.GET(request("GET", "/x"), ctx("not-an-id"))).status).toBe(404);
    expect(products.docs.find((d: any) => d._id === theirs)).toMatchObject({ isActive: true, name: cement.name });
  });

  it("edits details and price, and recomputes status", async () => {
    const { status, body } = await json(
      await one.PATCH(request("PATCH", "/x", { body: { reorderLevel: 40, price: { amount: 39000 }, brand: "" } }), ctx(mine))
    );
    expect(status).toBe(200);
    expect(body.data).toMatchObject({ reorderLevel: 40, status: "low", price: { amount: 39000 }, brand: null, qtyOnHand: 30 });
  });

  it("refuses stock changes through edits", async () => {
    const res = await json(await one.PATCH(request("PATCH", "/x", { body: { qtyOnHand: 999 } }), ctx(mine)));
    expect(res.status).toBe(400);
    expect(products.docs.find((d: any) => d._id === mine).qtyOnHand).toBe(30);
  });

  it("refuses to delete a product with stock held for orders", async () => {
    products.docs.find((d: any) => d._id === mine).qtyReserved = 5;
    expect((await one.DELETE(request("DELETE", "/x"), ctx(mine))).status).toBe(409);
    products.docs.find((d: any) => d._id === mine).qtyReserved = 0;
    expect((await one.DELETE(request("DELETE", "/x"), ctx(mine))).status).toBe(200);
    expect(products.docs.find((d: any) => d._id === mine).isActive).toBe(false);
  });

  it("adds photos, keeps at most 5, and removes them by edit", async () => {
    const upload = () => {
      const form = new FormData();
      form.append("file", new Blob([new Uint8Array([1, 2, 3])], { type: "image/jpeg" }), "p.jpg");
      return images.POST(request("POST", `/api/vendor/products/${mine}/images`, { form }), ctx(mine));
    };
    expect((await upload()).status).toBe(201);
    for (let i = 0; i < 4; i++) await upload();
    expect((await upload()).status).toBe(409);
    expect(products.docs.find((d: any) => d._id === mine).images).toHaveLength(5);

    const url = "https://res.cloudinary.com/x/p.jpg";
    const kept = await json(await one.PATCH(request("PATCH", "/x", { body: { images: [url] } }), ctx(mine)));
    expect(kept.body.data.images).toHaveLength(1);
    const foreign = await json(await one.PATCH(request("PATCH", "/x", { body: { images: ["https://evil/x.jpg"] } }), ctx(mine)));
    expect(foreign.status).toBe(400);
  });
});

describe("POST /api/vendor/stock/adjust and GET /api/vendor/stock/movements", () => {
  let mine: string;
  let theirs: string;
  beforeEach(async () => {
    mine = (await addProduct({ ...cement, qtyOnHand: 30 })).body.data._id;
    theirs = (await addProduct({ ...cement, qtyOnHand: 30 }, LOGIN_B)).body.data._id;
  });

  const change = async (body: Record<string, unknown>, login = LOGIN_A) =>
    json(await adjust.POST(request("POST", "/api/vendor/stock/adjust", { body, login })));

  it("adds and removes stock, with history", async () => {
    expect((await change({ productId: mine, type: "inward", qty: 50, note: "Truck" })).body.data.product).toMatchObject({
      qtyOnHand: 80,
      status: "available",
    });
    expect((await change({ productId: mine, type: "adjust", qty: -65 })).body.data.product).toMatchObject({
      qtyOnHand: 15,
      status: "low",
    });

    const { body } = await json(await history.GET(request("GET", `/api/vendor/stock/movements?productId=${mine}`)));
    expect(body.data.movements.map((m: any) => [m.type, m.qty, m.balanceAfter])).toEqual([
      ["adjust", -65, 15],
      ["inward", 50, 80],
      ["inward", 30, 30],
    ]);
  });

  it("takes a purchase and a selling price with stock coming in, so the product goes on sale", async () => {
    const unpriced = (await addProduct({ ...cement, name: "PPC Cement (50 kg)", masterSku: undefined })).body.data;
    expect(unpriced.price.amount).toBeNull();

    const res = await change({ productId: unpriced._id, type: "inward", qty: 100, purchasePrice: 35000, sellingPrice: 38000 });
    expect(res.status).toBe(200);
    expect(res.body.message).toBe("Stock and price updated");
    expect(res.body.data.product).toMatchObject({
      qtyOnHand: 100,
      status: "available",
      price: { amount: 38000 },
      purchasePrice: { amount: 35000 },
    });

    // The lot's cost is kept with the stock movement
    const { body } = await json(await history.GET(request("GET", `/api/vendor/stock/movements?productId=${unpriced._id}`)));
    expect(body.data.movements[0]).toMatchObject({ type: "inward", qty: 100, unitCost: 35000 });

    // Only the purchase price this time: the selling price stays
    const next = await change({ productId: unpriced._id, type: "inward", qty: 20, purchasePrice: 36000 });
    expect(next.body.data.product).toMatchObject({ qtyOnHand: 120, price: { amount: 38000 }, purchasePrice: { amount: 36000 } });

    // GST chosen with the stock: the selling price stays
    const gst = await change({ productId: unpriced._id, type: "inward", qty: 1, gstRate: 18 });
    expect(gst.body.data.product.price).toMatchObject({ amount: 38000, gstRate: 18 });
  });

  it("checks the prices", async () => {
    expect((await change({ productId: mine, type: "inward", qty: 5, sellingPrice: 0 })).body.field).toBe("sellingPrice");
    expect((await change({ productId: mine, type: "inward", qty: 5, sellingPrice: 380.5 })).body.field).toBe("sellingPrice");
    expect((await change({ productId: mine, type: "inward", qty: 5, purchasePrice: -1 })).body.field).toBe("purchasePrice");
    expect((await change({ productId: mine, type: "adjust", qty: -5, sellingPrice: 38000 })).status).toBe(400);
    expect((await change({ productId: mine, type: "inward", qty: 5, gstRate: 15 })).body.field).toBe("gstRate");
    expect((await change({ productId: mine, type: "adjust", qty: -5, gstRate: 18 })).status).toBe(400);
    // nothing changed
    expect(products.docs.find((d: any) => d._id === mine).qtyOnHand).toBe(30);
  });

  it("keeps a purchase price given with a new product, and its opening stock's cost", async () => {
    const p = (await addProduct({ ...cement, name: "White Cement", masterSku: undefined, qtyOnHand: 10, purchasePrice: 52000, price: { amount: 60000, gstRate: 28 } })).body.data;
    expect(p.purchasePrice.amount).toBe(52000);
    const { body } = await json(await history.GET(request("GET", `/api/vendor/stock/movements?productId=${p._id}`)));
    expect(body.data.movements[0]).toMatchObject({ note: "Opening stock", unitCost: 52000 });
  });

  it("checks type and quantity", async () => {
    expect((await change({ productId: mine, type: "dispatch", qty: 1 })).status).toBe(400);
    expect((await change({ productId: mine, type: "adjust", qty: 0 })).status).toBe(400);
    expect((await change({ productId: mine, type: "inward", qty: -4 })).status).toBe(400);
    expect((await change({ productId: mine, type: "inward", qty: "lots" })).status).toBe(400);
  });

  it("refuses going below reserved stock and says how much can go", async () => {
    products.docs.find((d: any) => d._id === mine).qtyReserved = 20;
    const res = await change({ productId: mine, type: "adjust", qty: -11 });
    expect(res.status).toBe(409);
    expect(res.body.message).toContain("at most 10");
  });

  it("can't touch or read another vendor's stock", async () => {
    expect((await change({ productId: theirs, type: "inward", qty: 5 })).status).toBe(404);
    expect(products.docs.find((d: any) => d._id === theirs).qtyOnHand).toBe(30);
    expect((await history.GET(request("GET", `/api/vendor/stock/movements?productId=${theirs}`))).status).toBe(404);
    expect((await change({ productId: mine, type: "inward", qty: 5 }, LOGIN_ADMIN)).status).toBe(403);
  });
});

describe("catalogue import routes (step 11)", () => {
  const csvForm = (text: string, name = "products.csv") => {
    const form = new FormData();
    form.append("file", new Blob([text], { type: "text/csv" }), name);
    return form;
  };

  it("imports a CSV uploaded from the app", async () => {
    const text = "masterSku,name,category,unit,price,qtyOnHand\nCEM-OPC-53-GRADE-CEMENT-50-KG,,,,380,40\n,My Own Sand,Aggregates,brass,4500,2";
    const { status, body } = await json(await importCsv.POST(request("POST", "/api/vendor/products/import", { form: csvForm(text) })));
    expect(status).toBe(200);
    expect(body.data).toMatchObject({ added: 2, updated: 0, errorCount: 0 });
    const listed = (await json(await list.GET(request("GET", "/api/vendor/products")))).body.data;
    expect(listed.total).toBe(2);
  });

  it("refuses files that aren't CSV, and builders", async () => {
    expect((await importCsv.POST(request("POST", "/x", { form: csvForm("a", "photo.jpg") }))).status).toBe(415);
    expect((await importCsv.POST(request("POST", "/x", { form: csvForm("name\nX"), login: LOGIN_ADMIN }))).status).toBe(403);
    const badHeader = await json(await importCsv.POST(request("POST", "/x", { form: csvForm("foo,bar\n1,2") })));
    expect(badHeader.status).toBe(400);
  });

  it("offers a template with the column names", async () => {
    const res = await importCsv.GET(request("GET", "/api/vendor/products/import"));
    expect(res.headers.get("content-type")).toContain("text/csv");
    expect((await res.text()).split("\n")[0]).toContain("masterSku,name,category");
  });

  it("adds the pre-filled list for the shop's own categories", async () => {
    const { status, body } = await json(await importMaster.POST(request("POST", "/api/vendor/products/import-master", { body: {} })));
    expect(status).toBe(200);
    expect(body.data.added).toBeGreaterThan(0);
    expect(products.docs.every((d: any) => d.category === "Cement" && d.qtyOnHand === 0)).toBe(true);
    const bad = await importMaster.POST(request("POST", "/x", { body: { categories: ["Food"] } }));
    expect(bad.status).toBe(400);
  });

  it("searches the master list and marks items already in the shop", async () => {
    await addProduct({ ...cement, masterSku: "CEM-OPC-53-GRADE-CEMENT-50-KG" });
    const { body } = await json(await masterItems.GET(request("GET", "/api/vendor/master-items?q=opc%2053&category=Cement")));
    const item = body.data.items.find((i: any) => i.masterSku === "CEM-OPC-53-GRADE-CEMENT-50-KG");
    expect(item).toMatchObject({ inList: true, unit: "bags" });
    expect(item.productId).toBeTruthy();
    expect(body.data.items.every((i: any) => i.category === "Cement")).toBe(true);
  });

  it("can leave out items the shop already has, so Add product only offers new ones", async () => {
    await addProduct({ ...cement, masterSku: "CEM-OPC-53-GRADE-CEMENT-50-KG" });
    const all = (await json(await masterItems.GET(request("GET", "/api/vendor/master-items?q=opc%2053&category=Cement")))).body.data;
    const fresh = (await json(await masterItems.GET(request("GET", "/api/vendor/master-items?q=opc%2053&category=Cement&hideAdded=1")))).body.data;
    expect(fresh.items.map((i: any) => i.masterSku)).not.toContain("CEM-OPC-53-GRADE-CEMENT-50-KG");
    expect(fresh.items.every((i: any) => i.inList === false)).toBe(true);
    expect(fresh.total).toBe(all.total - 1);
  });
});
