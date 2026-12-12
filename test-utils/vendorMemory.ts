// Test helper: in-memory VendorProduct and StockMovement collections for route
// tests. The real models are used for validation (status is computed by the
// schema); only reads and writes are redirected to Maps. Update pipelines and
// $expr filters are evaluated by ./mongoExpr, the way MongoDB would.

/* eslint-disable @typescript-eslint/no-explicit-any -- in-memory Mongo mocks */
import { Types } from "mongoose";
import { applyPipeline, evalExpr } from "./mongoExpr";

const plain = (v: any) => JSON.parse(JSON.stringify(v));
const get = (obj: any, path: string) => path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj);
const same = (a: any, b: any) => String(a) === String(b);

export const matches = (doc: any, filter: any): boolean =>
  Object.entries(filter).every(([key, cond]: [string, any]) => {
    if (key === "$or") return cond.some((f: any) => matches(doc, f));
    if (key === "$and") return cond.every((f: any) => matches(doc, f));
    if (key === "$expr") return !!evalExpr(doc, cond);
    // "images.url" matches any element of the array
    if (key === "images.url") return (doc.images ?? []).some((i: any) => i.url === cond);
    const value = get(doc, key);
    if (cond && typeof cond === "object" && !(cond instanceof Types.ObjectId) && !(cond instanceof Date)) {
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

const sortRows = (rows: any[], s: Record<string, number>) =>
  [...rows].sort((a, b) => {
    for (const [k, dir] of Object.entries(s)) {
      const av = a[k];
      const bv = b[k];
      const c = typeof av === "number" && typeof bv === "number" ? av - bv : String(av ?? "").localeCompare(String(bv ?? ""));
      if (c) return c * dir;
    }
    return 0;
  });

const query = (rows: any[]) => {
  let result = rows;
  const q: any = {
    select: () => q,
    sort: (s: Record<string, number>) => ((result = sortRows(result, s)), q),
    skip: (n: number) => ((result = result.slice(n)), q),
    limit: (n: number) => ((result = result.slice(0, n)), q),
    lean: async () => plain(result),
  };
  return q;
};

export const installVendorMemory = (VendorProduct: any, StockMovement: any) => {
  const products = new Map<string, any>();
  const movements: any[] = [];
  /** Set to make the next StockMovement write fail (tests the rollback) */
  const failures = { nextMovement: false };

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
  const all = () => [...products.values()];

  jest.spyOn(VendorProduct, "find").mockImplementation(((f: any) => query(all().filter((p) => matches(p, f)))) as any);
  jest.spyOn(VendorProduct, "findOne").mockImplementation(((f: any) => one(all().find((p) => matches(p, f)) ?? null)) as any);
  jest.spyOn(VendorProduct, "countDocuments").mockImplementation((async (f: any) => all().filter((p) => matches(p, f)).length) as any);
  jest.spyOn(VendorProduct, "exists").mockImplementation((async (f: any) => (all().some((p) => matches(p, f)) ? { _id: "x" } : null)) as any);
  jest.spyOn(VendorProduct, "aggregate").mockImplementation((async (pipeline: any[]) => {
    const m = pipeline[0].$match;
    const groups = new Map<string, any>();
    for (const p of all()) {
      if (!same(p.vendorId, m.vendorId) || p.isActive !== m.isActive) continue;
      const key = `${p.category}|${p.status}`;
      const g = groups.get(key) ?? { _id: { category: p.category, status: p.status }, n: 0 };
      g.n++;
      groups.set(key, g);
    }
    return [...groups.values()];
  }) as any);
  const createMany = async (docs: any[]) => {
    const created = docs.map((d) => new VendorProduct(d));
    for (const d of created) await store(d);
    return created;
  };
  jest.spyOn(VendorProduct, "create").mockImplementation(createMany as any);
  jest.spyOn(VendorProduct, "insertMany").mockImplementation(createMany as any);
  jest.spyOn(VendorProduct, "updateOne").mockImplementation((async (f: any, u: any) => {
    const p = all().find((x) => matches(x, f));
    if (!p) return { modifiedCount: 0 };
    Object.assign(p, u.$set);
    return { modifiedCount: 1 };
  }) as any);
  jest.spyOn(VendorProduct, "updateMany").mockImplementation((async (f: any, u: any) => {
    const hits = all().filter((x) => matches(x, f));
    hits.forEach((p) => Object.assign(p, u.$set));
    return { modifiedCount: hits.length };
  }) as any);
  jest.spyOn(VendorProduct, "findOneAndUpdate").mockImplementation(((f: any, u: any) => {
    const p = all().find((x) => matches(x, f));
    if (!p) return one(null);
    let next = p;
    if (Array.isArray(u)) next = applyPipeline(p, u); // atomic stock update
    if (u.$push) next = { ...p, images: [...(p.images ?? []), u.$push.images] };
    if (u.$pull) next = { ...p, images: (p.images ?? []).filter((i: any) => i.url !== u.$pull.images.url) };
    products.set(String(p._id), next);
    return one(next);
  }) as any);
  jest.spyOn(VendorProduct.prototype, "save").mockImplementation(async function (this: any) {
    await store(this);
    return this;
  });

  jest.spyOn(StockMovement, "create").mockImplementation((async (docs: any[]) => {
    if (failures.nextMovement) {
      failures.nextMovement = false;
      throw new Error("movement write failed");
    }
    const created = docs.map((d) => new StockMovement(d));
    for (const d of created) {
      await d.validate();
      movements.push(d.toObject());
    }
    return created;
  }) as any);
  jest.spyOn(StockMovement, "find").mockImplementation(((f: any) => query(movements.filter((m) => matches(m, f)))) as any);
  jest.spyOn(StockMovement, "countDocuments").mockImplementation((async (f: any) => movements.filter((m) => matches(m, f)).length) as any);

  const reset = () => {
    products.clear();
    movements.length = 0;
    failures.nextMovement = false;
  };
  return { products, movements, failures, reset };
};
