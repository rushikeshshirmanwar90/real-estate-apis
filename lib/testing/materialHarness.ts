/* eslint-disable @typescript-eslint/no-explicit-any -- test helpers for route handlers */
// Helpers for tests that call the material and payment route handlers against the
// test database (see replSetDb.ts): an in-memory cache in place of Redis, a
// signed-in owner, a request builder and seed data.
import mongoose, { Types } from "mongoose";
import { NextRequest } from "next/server";

// ─── In-memory cache with the same API as lib/utils/redis-helpers ───────────
export const cacheStore = new Map<string, string>();
const globToRegExp = (pattern: string) =>
  new RegExp(`^${pattern.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);

export const fakeRedisHelpers = {
  safeRedisGetCache: async (key: string) => cacheStore.get(key) ?? null,
  safeRedisSetCache: async (key: string, value: string) => {
    cacheStore.set(key, value);
    return "OK";
  },
  safeRedisDelCache: async (...keys: string[]) => keys.reduce((n, k) => n + (cacheStore.delete(k) ? 1 : 0), 0),
  safeRedisKeysCache: async (pattern: string) => [...cacheStore.keys()].filter((k) => globToRegExp(pattern).test(k)),
  invalidateCachePattern: async (pattern: string) => {
    const keys = [...cacheStore.keys()].filter((k) => globToRegExp(pattern).test(k));
    keys.forEach((k) => cacheStore.delete(k));
    return keys.length;
  },
};

// ─── Ids and a signed-in owner ─────────────────────────────────────────────
export const COMPANY = "64b000000000000000000a01";
export const SITE_A = "64b000000000000000000b01";
export const SITE_B = "64b000000000000000000b02";
export const OWNER_LOGIN = "64b000000000000000000c01";

export const ownerSession = {
  kind: "user" as const,
  loginUserId: OWNER_LOGIN,
  email: "owner@build.in",
  userType: "admin",
  userId: "64b000000000000000000c11",
  role: null,
  clientIds: [COMPANY],
  vendorId: null,
};

// ─── Calling a handler ─────────────────────────────────────────────────────
export async function call(
  handler: (req: NextRequest, ctx?: any) => Promise<Response>,
  method: string,
  path: string,
  body?: unknown,
  ctx?: any
): Promise<{ status: number; body: any }> {
  const req = new NextRequest(`http://localhost${path}`, {
    method,
    headers: { "content-type": "application/json", authorization: "Bearer test" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const res = await handler(req, ctx);
  return { status: res.status, body: await res.json() };
}

// ─── Seed data ─────────────────────────────────────────────────────────────
export type BatchSeed = {
  _id?: string;
  name?: string;
  unit?: string;
  specs?: Record<string, unknown>;
  qnt: number;
  perUnitCost: number;
  totalCost?: number;
  contractor_name?: string;
  paymentStatus?: "full" | "partial" | "unpaid";
  amountPaid?: number;
  billAmount?: number;
  sectionId?: string;
};

export const batch = (b: BatchSeed) => ({
  _id: new Types.ObjectId(b._id),
  name: b.name ?? "Cement",
  unit: b.unit ?? "bags",
  specs: b.specs ?? {},
  qnt: b.qnt,
  perUnitCost: b.perUnitCost,
  totalCost: b.totalCost ?? b.qnt * b.perUnitCost,
  ...(b.contractor_name !== undefined ? { contractor_name: b.contractor_name } : {}),
  ...(b.paymentStatus !== undefined ? { paymentStatus: b.paymentStatus } : {}),
  ...(b.amountPaid !== undefined ? { amountPaid: b.amountPaid } : {}),
  ...(b.billAmount !== undefined ? { billAmount: b.billAmount } : {}),
  ...(b.sectionId !== undefined ? { sectionId: b.sectionId } : {}),
});

/** Writes a project straight into the collection, like data already stored */
export async function seedProject(
  id: string,
  opts: { batches?: BatchSeed[]; used?: any[]; spent?: number; name?: string } = {}
) {
  await mongoose.connection.collection("projects").insertOne({
    _id: new Types.ObjectId(id),
    name: opts.name ?? (id === SITE_A ? "Site A" : "Site B"),
    address: "Pune",
    clientId: new Types.ObjectId(COMPANY),
    MaterialAvailable: (opts.batches ?? []).map(batch),
    MaterialUsed: opts.used ?? [],
    spent: opts.spent ?? 0,
  });
}

export async function readProject(id: string): Promise<any> {
  return mongoose.connection.collection("projects").findOne({ _id: new Types.ObjectId(id) });
}

export async function readBatch(projectId: string, batchId: string): Promise<any> {
  const p = await readProject(projectId);
  return (p?.MaterialAvailable ?? []).find((m: any) => String(m._id) === batchId) ?? null;
}
