/* eslint-disable @typescript-eslint/no-explicit-any -- a test double for Mongo documents */
// Tiny in-memory stand-in for a Mongo collection, for jest tests only.
// It understands just what the vendor stock code uses: equality, $lte/$gte/$exists/
// $regex, $and/$or, $expr, $set/$push/$inc updates, and update pipelines with
// $add/$subtract/$round/$lte/$gte/$switch/$literal/$mergeObjects/$$REMOVE/$$NOW.
// Each call runs synchronously on the stored document, like a single Mongo write,
// so tests of "two changes at once" exercise the real conditions.

let counter = 0;
export const newId = () => (BigInt("0x64b0000000000000") + BigInt(++counter)).toString(16).padStart(24, "0");

const clone = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
const getPath = (doc: any, path: string) => path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), doc);
// Dates are stored as ISO strings, so a Date in a filter matches its ISO form
const text = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v));
const same = (a: unknown, b: unknown) => (a == null && b == null) || text(a) === text(b);

/** Evaluates an aggregation expression against a document. */
export const evalExpr = (expr: any, doc: any): any => {
  if (typeof expr === "string") {
    if (expr === "$$NOW") return new Date().toISOString();
    if (expr === "$$REMOVE") return undefined;
    return expr.startsWith("$") ? getPath(doc, expr.slice(1)) : expr;
  }
  if (expr === null || typeof expr !== "object" || Array.isArray(expr)) return expr;
  const [op] = Object.keys(expr);
  const args = expr[op];
  const ev = (e: any) => evalExpr(e, doc);
  switch (op) {
    case "$literal": return args;
    case "$add": return args.map(ev).reduce((a: number, b: number) => (a ?? 0) + (b ?? 0), 0);
    case "$subtract": return (ev(args[0]) ?? 0) - (ev(args[1]) ?? 0);
    case "$max": return Math.max(...args.map(ev));
    case "$min": return Math.min(...args.map(ev));
    case "$and": return args.every((x: any) => !!ev(x));
    case "$or": return args.some((x: any) => !!ev(x));
    case "$divide": return ev(args[0]) / ev(args[1]);
    case "$multiply": return args.map(ev).reduce((a: number, b: number) => a * b, 1);
    case "$ifNull": { const v = ev(args[0]); return v === null || v === undefined ? ev(args[1]) : v; }
    case "$round": { const f = 10 ** (args[1] ?? 0); return Math.round(ev(args[0]) * f) / f; }
    case "$lte": return ev(args[0]) <= ev(args[1]);
    case "$gte": return ev(args[0]) >= ev(args[1]);
    case "$switch": {
      for (const b of args.branches) if (ev(b.case)) return ev(b.then);
      return ev(args.default);
    }
    case "$mergeObjects": return Object.assign({}, ...args.map(ev));
    default: {
      // A plain object of expressions
      const out: any = {};
      for (const [k, v] of Object.entries(expr)) out[k] = ev(v);
      return out;
    }
  }
};

const matchCond = (value: any, cond: any): boolean => {
  if (cond instanceof RegExp) return matchCond(value, { $regex: cond.source, $options: cond.flags });
  if (cond && typeof cond === "object" && !Array.isArray(cond) && Object.keys(cond).some((k) => k.startsWith("$"))) {
    return Object.entries(cond).every(([op, arg]: [string, any]) => {
      // Dates are stored as ISO strings; compare them as times
      const num = (x: any) => (x instanceof Date ? x.getTime() : typeof x === "string" && arg instanceof Date ? Date.parse(x) : x);
      if (op === "$lte") return value !== undefined && num(value) <= num(arg);
      if (op === "$gte") return value !== undefined && num(value) >= num(arg);
      if (op === "$lt") return value !== undefined && num(value) < num(arg);
      if (op === "$gt") return value !== undefined && num(value) > num(arg);
      if (op === "$ne") return !same(value, arg);
      if (op === "$in") return arg.some((a: unknown) => same(value, a));
      if (op === "$nin") return !arg.some((a: unknown) => same(value, a));
      if (op === "$exists") return (value !== undefined) === !!arg;
      if (op === "$type") return arg === "string" ? typeof value === "string" : arg === "number" ? typeof value === "number" : true;
      if (op === "$options") return true;
      if (op === "$regex") {
        const rx = new RegExp(arg, cond.$options ?? "");
        return Array.isArray(value) ? value.some((v) => rx.test(String(v))) : value != null && rx.test(String(value));
      }
      throw new Error(`memoryMongo: unsupported operator ${op}`);
    });
  }
  if (Array.isArray(value)) return value.some((v) => same(v, cond));
  return same(value, cond);
};

/** Great-circle distance in metres between two [longitude, latitude] points */
export const haversineMetres = ([lng1, lat1]: number[], [lng2, lat2]: number[]) => {
  const rad = (d: number) => (d * Math.PI) / 180;
  const a =
    Math.sin(rad(lat2 - lat1) / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lng2 - lng1) / 2) ** 2;
  return 2 * 6378100 * Math.asin(Math.sqrt(a));
};

export const matches = (doc: any, filter: any): boolean =>
  Object.entries(filter ?? {}).every(([key, cond]: [string, any]) => {
    if (key === "$and") return cond.every((f: any) => matches(doc, f));
    if (key === "$or") return cond.some((f: any) => matches(doc, f));
    if (key === "$expr") return !!evalExpr(cond, doc);
    return matchCond(getPath(doc, key), cond);
  });

const applyUpdate = (doc: any, update: any) => {
  if (Array.isArray(update)) {
    for (const stage of update) {
      const set = stage.$set ?? {};
      const values = Object.fromEntries(Object.entries(set).map(([k, e]) => [k, evalExpr(e, doc)]));
      for (const [k, v] of Object.entries(values)) {
        if (v === undefined) delete doc[k];
        else doc[k] = v;
      }
    }
    return;
  }
  for (const [path, v] of Object.entries(update.$set ?? {})) {
    const keys = path.split(".");
    const last = keys.pop()!;
    const parent = keys.reduce((o, k) => (o[k] ??= {}), doc);
    parent[last] = clone(v);
  }
  for (const [path, v] of Object.entries(update.$inc ?? {})) doc[path] = (doc[path] ?? 0) + (v as number);
  // Numbers compare as numbers; dates (stored as ISO strings) compare as text
  const cmp = (a: any, b: any) => (typeof a === "number" && typeof b === "number" ? a - b : String(a).localeCompare(String(b)));
  for (const [path, v] of Object.entries(update.$min ?? {})) if (doc[path] === undefined || cmp(clone(v), doc[path]) < 0) doc[path] = clone(v);
  for (const [path, v] of Object.entries(update.$max ?? {})) if (doc[path] === undefined || cmp(clone(v), doc[path]) > 0) doc[path] = clone(v);
  for (const path of Object.keys(update.$unset ?? {})) delete doc[path];
  for (const [path, v] of Object.entries(update.$push ?? {})) {
    const each = v && typeof v === "object" && "$each" in (v as any) ? (v as any).$each : [v];
    // Dotted paths ("payment.history") push into the nested array, as in MongoDB
    const keys = path.split(".");
    const last = keys.pop()!;
    const parent = keys.reduce((o, k) => (o[k] ??= {}), doc);
    (parent[last] ??= []).push(...clone(each));
  }
  for (const [path, dir] of Object.entries(update.$pop ?? {})) if (Array.isArray(doc[path])) {
    if (dir === 1) doc[path].pop();
    else doc[path].shift();
  }
};

/** The document an upsert creates: the filter's plain equality fields, then $setOnInsert. */
const upsertBase = (filter: any, update: any) => {
  const doc: any = {};
  for (const [k, v] of Object.entries(filter ?? {})) {
    if (k.startsWith("$")) continue;
    if (v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).some((x) => x.startsWith("$"))) continue;
    doc[k] = clone(v);
  }
  Object.assign(doc, clone(update.$setOnInsert ?? {}));
  return doc;
};

/** A query result supporting the chain calls the routes use. */
const query = (getRows: () => any[], single: boolean) => {
  let sortSpec: Record<string, 1 | -1> | null = null;
  let skip = 0;
  let limit = Infinity;
  const run = () => {
    let rows = getRows();
    if (sortSpec) {
      const spec = Object.entries(sortSpec);
      rows = [...rows].sort((a, b) => {
        for (const [k, dir] of spec) {
          const x = getPath(a, k), y = getPath(b, k);
          if (x < y) return -dir;
          if (x > y) return dir;
        }
        return 0;
      });
    }
    rows = rows.slice(skip, skip + limit);
    return single ? clone(rows[0] ?? null) : clone(rows);
  };
  const q: any = {
    select: () => q,
    session: () => q,
    sort: (s: any) => ((sortSpec = s), q),
    skip: (n: number) => ((skip = n), q),
    limit: (n: number) => ((limit = n), q),
    lean: () => q,
    exec: async () => run(),
    then: (res: any, rej: any) => Promise.resolve().then(run).then(res, rej),
  };
  return q;
};

/** An in-memory collection with the Model methods the vendor code calls. */
export const memoryCollection = (opts: { defaults?: (doc: any) => any; uniqueBy?: (doc: any) => string | null } = {}) => {
  const docs: any[] = [];
  const failNext: { create?: Error } = {};

  const checkUnique = (doc: any, ignore?: any) => {
    const key = opts.uniqueBy?.(doc);
    if (key && docs.some((d) => d !== ignore && opts.uniqueBy!(d) === key)) {
      throw Object.assign(new Error("E11000 duplicate key"), { code: 11000 });
    }
  };

  const model = {
    docs,
    failNext,
    reset: () => docs.splice(0, docs.length),
    insert: (doc: any) => {
      const full = { _id: newId(), ...(opts.defaults ? opts.defaults(doc) : doc) };
      docs.push(clone(full));
      return full;
    },
    create: async (input: any[] | any) => {
      if (failNext.create) {
        const e = failNext.create;
        delete failNext.create;
        throw e;
      }
      const list = Array.isArray(input) ? input : [input];
      const created = list.map((d) => {
        const full = { _id: newId(), ...(opts.defaults ? opts.defaults(clone(d)) : clone(d)) };
        checkUnique(full);
        docs.push(full);
        return { ...clone(full), toObject: () => clone(full) };
      });
      return Array.isArray(input) ? created : created[0];
    },
    /** ordered: false semantics: good rows go in, bad ones are reported like the driver does */
    insertMany: async (input: any[]) => {
      const insertedDocs: any[] = [];
      const writeErrors: any[] = [];
      input.forEach((d, index) => {
        try {
          const full = { _id: newId(), ...(opts.defaults ? opts.defaults(clone(d)) : clone(d)) };
          checkUnique(full);
          docs.push(full);
          insertedDocs.push(clone(full));
        } catch (e: any) {
          writeErrors.push({ index, err: { index, errmsg: e.code === 11000 ? "E11000 duplicate key" : e.message } });
        }
      });
      if (writeErrors.length) throw Object.assign(new Error("insertMany failed"), { insertedDocs, writeErrors });
      return insertedDocs;
    },
    bulkWrite: async (ops: any[]) => {
      let matchedCount = 0;
      for (const op of ops) {
        const d = docs.find((x) => matches(x, op.updateOne.filter));
        if (!d) continue;
        applyUpdate(d, op.updateOne.update);
        matchedCount++;
      }
      return { matchedCount, modifiedCount: matchedCount };
    },
    find: (filter: any) => query(() => docs.filter((d) => matches(d, filter)), false),
    findOne: (filter: any) => query(() => docs.filter((d) => matches(d, filter)), true),
    findById: (id: any) => query(() => docs.filter((d) => same(d._id, id)), true),
    exists: async (filter: any) => {
      const d = docs.find((x) => matches(x, filter));
      return d ? { _id: d._id } : null;
    },
    countDocuments: async (filter: any) => docs.filter((d) => matches(d, filter)).length,
    findOneAndUpdate: (filter: any, update: any, options: any = {}) =>
      query(() => {
        let d = docs.find((x) => matches(x, filter));
        if (!d && options.upsert && !Array.isArray(update)) {
          d = { _id: newId(), ...(opts.defaults ? opts.defaults(upsertBase(filter, update)) : upsertBase(filter, update)) };
          checkUnique(d);
          docs.push(d);
          const { $setOnInsert: _ignored, ...rest } = update;
          void _ignored;
          applyUpdate(d, rest);
          return [options.new ? d : null];
        }
        if (!d) return [];
        const before = clone(d);
        applyUpdate(d, update);
        try {
          checkUnique(d, d);
        } catch (e) {
          Object.assign(d, before);
          throw e;
        }
        return [options.new ? d : before];
      }, true),
    findByIdAndUpdate(id: any, update: any, options: any = {}) {
      return this.findOneAndUpdate({ _id: id }, update, options);
    },
    updateOne: async (filter: any, update: any, options: any = {}) => {
      const d = docs.find((x) => matches(x, filter));
      if (!d) {
        if (!options.upsert || Array.isArray(update)) return { matchedCount: 0, modifiedCount: 0 };
        const created = { _id: newId(), ...(opts.defaults ? opts.defaults(upsertBase(filter, update)) : upsertBase(filter, update)) };
        checkUnique(created);
        docs.push(created);
        const { $setOnInsert: _ignored, ...rest } = update;
        void _ignored;
        applyUpdate(created, rest);
        return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
      }
      applyUpdate(d, update);
      return { matchedCount: 1, modifiedCount: 1 };
    },
    updateMany: async (filter: any, update: any) => {
      const hits = docs.filter((x) => matches(x, filter));
      for (const d of hits) applyUpdate(d, update);
      return { matchedCount: hits.length, modifiedCount: hits.length };
    },
    deleteOne: async (filter: any) => {
      const i = docs.findIndex((x) => matches(x, filter));
      if (i >= 0) docs.splice(i, 1);
      return { deletedCount: i >= 0 ? 1 : 0 };
    },
    /** Only the $match + $group by fields shape used for the Stock tab counts */
    // Runs the stages in order. Supports $geoNear (first stage, spherical, metres),
    // $match (with $expr), $limit, $project (fields are kept as they are) and a
    // counting $group ({ _id: expr, n: { $sum: 1 } }).
    aggregate: async (pipeline: any[]) => {
      let rows: any[] = docs.slice();
      for (const stage of pipeline) {
        const [op] = Object.keys(stage);
        const arg = stage[op];
        if (op === "$geoNear") {
          const [lng, lat] = arg.near.coordinates;
          rows = rows
            .filter((d) => matches(d, arg.query ?? {}) && Array.isArray(d.location?.coordinates))
            .map((d) => ({ ...d, [arg.distanceField]: haversineMetres([lng, lat], d.location.coordinates) }))
            .filter((d) => arg.maxDistance === undefined || d[arg.distanceField] <= arg.maxDistance)
            .sort((a, b) => a[arg.distanceField] - b[arg.distanceField]);
        } else if (op === "$match") {
          rows = rows.filter((d) => matches(d, arg));
        } else if (op === "$limit") {
          rows = rows.slice(0, arg);
        } else if (op === "$project") {
          // fields kept as they are
        } else if (op === "$group") {
          const out = new Map<string, any>();
          for (const d of rows) {
            const id = evalExpr(arg._id, d);
            const key = JSON.stringify(id);
            const row = out.get(key) ?? { _id: id, n: 0 };
            row.n += 1;
            out.set(key, row);
          }
          rows = [...out.values()];
        } else {
          throw new Error(`memoryMongo: unsupported stage ${op}`);
        }
      }
      return clone(rows);
    },
  };
  return model;
};
