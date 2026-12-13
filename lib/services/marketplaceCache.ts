import { createHash } from "crypto";
import type { Schema } from "mongoose";
import { client } from "@/lib/redis";
import { logger } from "@/lib/utils/logger";

// 60-second cache for builder marketplace searches (Xsite-Vendor-Plan.md step 16).
//
// Every cached answer is stored under the current "marketplace version". Any write
// to a vendor, a product or a builder↔vendor link bumps the version, so all older
// answers stop being used at once, with no key scanning. Searches are cached per
// project, which also fixes the builder company (and so its blocks and favourites).
// Without Redis (REDIS_ENABLED not "true") nothing is cached.

const VERSION_KEY = "marketplace:version";
export const MARKETPLACE_TTL_SEC = 60;

/** Call after anything that changes what builders see. Never throws. */
export async function marketplaceChanged(): Promise<void> {
  if (!client) return;
  try {
    await client.incr(VERSION_KEY);
  } catch (error) {
    logger.warn("Couldn't bump the marketplace cache version", { error: String(error) });
  }
}

const hashOf = (parts: Record<string, unknown>) =>
  createHash("sha1").update(JSON.stringify(parts)).digest("hex").slice(0, 20);

/** Returns the cached answer for these parts, or computes, stores and returns it. */
export async function cachedMarketplace<T>(kind: string, parts: Record<string, unknown>, compute: () => Promise<T>): Promise<T> {
  if (!client) return compute();
  let key: string | null = null;
  try {
    const version = (await client.get(VERSION_KEY)) ?? "0";
    key = `marketplace:${version}:${kind}:${hashOf(parts)}`;
    const hit = await client.get(key);
    if (hit) return JSON.parse(hit) as T;
  } catch (error) {
    logger.warn("Marketplace cache read failed", { kind, error: String(error) });
  }
  const value = await compute();
  if (key) {
    try {
      await client.set(key, JSON.stringify(value), "EX", MARKETPLACE_TTL_SEC);
    } catch (error) {
      logger.warn("Marketplace cache write failed", { kind, error: String(error) });
    }
  }
  return value;
}

const WRITE_HOOKS = [
  "save",
  "insertMany",
  "bulkWrite",
  "findOneAndUpdate",
  "updateOne",
  "updateMany",
  "deleteOne",
  "deleteMany",
] as const;

/**
 * Makes every write through this schema's model bump the marketplace version.
 * Used by Vendor, VendorProduct and VendorLink, so later code can't forget to.
 */
export function bumpMarketplaceOnWrite(schema: Schema): void {
  for (const hook of WRITE_HOOKS) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- one hook for documents, queries and models
    (schema as any).post(hook, function () {
      void marketplaceChanged();
    });
  }
}
