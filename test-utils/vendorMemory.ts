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

export const installVendorMemory = (VendorProduct: any, StockMovement: any, CatalogueItem?: any) => {
  const products = new Map<string, any>();
  const catalogueItems = new Map<string, any>();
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
  // $match then $group with { $sum: 1 } counts, grouped by one field or several
  jest.spyOn(VendorProduct, "aggregate").mockImplementation((async (pipeline: any[]) => {
    const match = pipeline.find((st) => st.$match)?.$match ?? {};
    const group = pipeline.find((st) => st.$group)?.$group;
    const rows = all().filter((p) => matches(p, match));
    const keyOf = (p: any) =>
      typeof group._id === "string" ? get(p, group._id.slice(1)) : Object.fromEntries(Object.entries(group._id).map(([k, v]) => [k, get(p, String(v).slice(1))]));
    const countField = Object.keys(group).find((k) => k !== "_id")!;
    const groups = new Map<string, any>();
    for (const p of rows) {
      const id = keyOf(p);
      const g = groups.get(JSON.stringify(id)) ?? { _id: id, [countField]: 0 };
      g[countField]++;
      groups.set(JSON.stringify(id), g);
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
  jest.spyOn(VendorProduct, "deleteMany").mockImplementation((async (f: any) => {
    const hits = all().filter((x) => matches(x, f));
    hits.forEach((p) => products.delete(String(p._id)));
    return { deletedCount: hits.length };
  }) as any);
  jest.spyOn(VendorProduct, "updateOne").mockImplementation((async (f: any, u: any) => {
    const p = all().find((x) => matches(x, f));
    if (!p) return { modifiedCount: 0 };
    Object.assign(p, u.$set);
    return { modifiedCount: 1 };
  }) as any);
  jest.spyOn(VendorProduct, "updateMany").mockImplementation((async (f: any, u: any) => {
    const hits = all().filter((x) => matches(x, f));
    hits.forEach((p) => {
      Object.assign(p, u.$set);
      for (const k of Object.keys(u.$unset ?? {})) delete p[k];
    });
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
  jest.spyOn(StockMovement, "insertMany").mockImplementation((async (docs: any[]) => {
    if (failures.nextMovement) {
      failures.nextMovement = false;
      throw new Error("movement write failed");
    }
    const created = docs.map((d) => new StockMovement(d));
    for (const d of created) await d.validate();
    created.forEach((d) => movements.push(d.toObject()));
    return created;
  }) as any);
  jest.spyOn(StockMovement, "find").mockImplementation(((f: any) => query(movements.filter((m) => matches(m, f)))) as any);
  jest.spyOn(StockMovement, "countDocuments").mockImplementation((async (f: any) => movements.filter((m) => matches(m, f)).length) as any);

  if (CatalogueItem) {
    // Shop-added catalogue products, unique by masterSku and normalizedKey like the real indexes
    const items = () => [...catalogueItems.values()];
    const storeItem = async (doc: any) => {
      await doc.validate();
      const obj = doc.toObject();
      const clash = items().find(
        (i) => !same(i._id, obj._id) && (i.masterSku === obj.masterSku || i.normalizedKey === obj.normalizedKey)
      );
      if (clash) throw Object.assign(new Error("E11000 duplicate key"), { code: 11000 });
      catalogueItems.set(String(obj._id), { ...obj, createdAt: obj.createdAt ?? new Date(), updatedAt: new Date() });
    };
    const oneItem = (row: any) => ({
      select: () => oneItem(row),
      lean: async () => (row ? plain(row) : null),
      then: (res: any, rej: any) => Promise.resolve(row ? CatalogueItem.hydrate(plain(row)) : null).then(res, rej),
    });
    jest.spyOn(CatalogueItem, "find").mockImplementation(((f: any) => query(items().filter((i) => matches(i, f)))) as any);
    jest.spyOn(CatalogueItem, "findOne").mockImplementation(((f: any) => oneItem(items().find((i) => matches(i, f)) ?? null)) as any);
    jest.spyOn(CatalogueItem, "countDocuments").mockImplementation((async (f: any) => items().filter((i) => matches(i, f)).length) as any);
    jest.spyOn(CatalogueItem, "exists").mockImplementation((async (f: any) => (items().some((i) => matches(i, f)) ? { _id: "x" } : null)) as any);
    jest.spyOn(CatalogueItem, "create").mockImplementation((async (data: any) => {
      const doc = new CatalogueItem(data);
      await storeItem(doc);
      return doc;
    }) as any);
    jest.spyOn(CatalogueItem.prototype, "save").mockImplementation(async function (this: any) {
      await storeItem(this);
      return this;
    });
  }

  const reset = () => {
    products.clear();
    catalogueItems.clear();
    movements.length = 0;
    failures.nextMovement = false;
  };
  return { products, movements, catalogueItems, failures, reset };
};
