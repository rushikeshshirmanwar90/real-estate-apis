import crypto from "crypto";
import connect from "@/lib/db";
import { client, safeRedisOperation } from "@/lib/redis";
import { CatalogueItem, type ICatalogueItem } from "@/lib/models/Xsite/CatalogueItem";
import { getCatalogue, type MasterItem } from "@/lib/services/materialsCatalogue";
import { logger } from "@/lib/utils/logger";
import type { MaterialUnit } from "@/lib/services/vendorStock";

// The full catalogue vendors browse: the Xsite master list (CSV shipped with the
// code, 2,469 products) plus products added by shops (CatalogueItem in MongoDB,
// decision 12 Dec 2026).
//
// Redis keeps every API server in step without reading MongoDB on each request:
//   catalogue:shop-items:version   bumped whenever a shop item is added or edited
//   catalogue:shop-items:<version> the shop items as JSON (1 hour)
// Each server keeps the merged catalogue in memory and only rebuilds it when the
// version changes. Without Redis, the in-memory copy is refreshed every 30 seconds.

export type CatalogueSource = "xsite" | "shops";
export type CatalogueEntry = MasterItem & { source: CatalogueSource };

export interface MergedCatalogue {
  version: string;
  builtAt: number;
  items: CatalogueEntry[];
  bySku: Map<string, CatalogueEntry>;
  haystack: Map<string, string>;
  tree: { name: string; count: number; subcategories: { name: string; count: number }[] }[];
}

const VERSION_KEY = "catalogue:shop-items:version";
const itemsKey = (version: string) => `catalogue:shop-items:${version}`;
const REDIS_ITEMS_TTL_SEC = 60 * 60;
const LOCAL_TTL_MS = 30 * 1000;
export const OTHER_SUBCATEGORY = "Other";

const CAT_CODE: Record<string, string> = {
  Cement: "CEM", Aggregates: "AGG", "Bricks & Blocks": "BRK", Steel: "STL", Chemicals: "CHM",
  "Wood & Plywood": "WPL", Plumbing: "PLB", Electrical: "ELE", "Tiles & Stone": "TLS", Paints: "PNT",
  Hardware: "HDW", Roofing: "ROF", "Glass & Aluminium": "GLA", "Tools & Safety": "TSF",
};

// ---------------------------------------------------------------------------
// Matching: the same product typed differently gets the same key
// ---------------------------------------------------------------------------

/** Words that describe a product, lower case, each once, sorted ("50 kg" and "50kg" match). */
export const productTokens = (p: { name: string; brand?: string | null; grade?: string | null; size?: string | null }) => {
  const text = [p.name, p.brand, p.grade, p.size]
    .filter(Boolean)
    .join(" ")
    .toLowerCase()
    // Sizes like 1-1/2" and 1/2" must stay different: write fractions as decimals
    .replace(/(\d+)-(\d+)\/(\d+)/g, (_m, w, n, d) => String(Number(w) + Number(n) / Number(d)))
    .replace(/(\d+)\/(\d+)/g, (_m, n, d) => String(Number(n) / Number(d)))
    .replace(/&/g, " and ")
    .replace(/sq\.?\s*(mm|ft|m)\b/g, "sq$1")
    .replace(/(\d)\s+(mm|cm|m|kg|g|l|ltr|ft|inch|in|w|a|hp|sqmm|swg)\b/g, "$1$2")
    .replace(/[^a-z0-9.]+/g, " ")
    .replace(/\.(?!\d)/g, " ");
  return Array.from(new Set(text.split(" ").filter(Boolean))).sort();
};

/** Identifies a product regardless of word order, case and spacing, within a category and unit. */
export const catalogueKey = (p: {
  category: string;
  unit: string;
  name: string;
  brand?: string | null;
  grade?: string | null;
  size?: string | null;
}) => `${p.category}|${p.unit}|${productTokens(p).join(" ")}`;

let masterKeys: Map<string, MasterItem> | null = null;
/**
 * Xsite-list products by key. Their names already carry the details that tell
 * products apart ("TMT Bar 12 mm Fe 500D", "River Sand"), so each is also found
 * by its name alone (a shop typing "river sand" without the grade "Natural"),
 * unless two products would share that name key.
 */
const masterByKey = () => {
  if (!masterKeys) {
    const full = new Map<string, MasterItem>();
    const byName = new Map<string, MasterItem | null>(); // null = ambiguous
    for (const item of getCatalogue().items) {
      const key = catalogueKey(item);
      if (!full.has(key)) full.set(key, item);
      const nameKey = catalogueKey({ category: item.category, unit: item.unit, name: item.name });
      byName.set(nameKey, byName.has(nameKey) && byName.get(nameKey)?.masterSku !== item.masterSku ? null : item);
    }
    masterKeys = new Map(full);
    for (const [key, item] of byName) if (item && !masterKeys.has(key)) masterKeys.set(key, item);
  }
  return masterKeys;
};

/** The Xsite-list product with this key, if any */
export const findMasterByKey = (key: string) => masterByKey().get(key);

/** A subcategory the category already has (any case), else "Other" */
export const resolveSubcategory = (category: string, subcategory?: string | null) => {
  const wanted = (subcategory ?? "").trim().toLowerCase();
  const known = getCatalogue().tree.find((c) => c.name === category)?.subcategories.map((s) => s.name) ?? [];
  return known.find((s) => s.toLowerCase() === wanted) ?? OTHER_SUBCATEGORY;
};

const slug = (s: string) =>
  s.toUpperCase().replace(/&/g, "AND").replace(/\./g, "P").replace(/[^A-Z0-9]+/g, "-").replace(/^-|-$/g, "");

/** SKU for a shop-added product: category code, "S" for shop, name, and a short hash of its key */
export const shopSku = (p: { category: string; name: string; size?: string | null }, key: string) => {
  const hash = crypto.createHash("sha1").update(key).digest("hex").slice(0, 5).toUpperCase();
  const body = slug([p.name, p.size].filter(Boolean).join(" ")).slice(0, 40).replace(/-+$/, "");
  return `${CAT_CODE[p.category] ?? "GEN"}-S-${body}-${hash}`;
};

const toEntry = (doc: Pick<ICatalogueItem, "masterSku" | "name" | "category" | "subcategory" | "brand" | "grade" | "size" | "unit" | "gstRate" | "hsn" | "searchTokens">): CatalogueEntry => ({
  masterSku: doc.masterSku,
  name: doc.name,
  category: doc.category,
  subcategory: doc.subcategory,
  brand: doc.brand ?? "",
  grade: doc.grade ?? "",
  size: doc.size ?? "",
  unit: doc.unit as MaterialUnit,
  gstRate: doc.gstRate ?? 18,
  hsn: doc.hsn ?? "",
  reorderLevel: 0,
  searchTokens: doc.searchTokens ?? [],
  core: false,
  source: "shops",
});

// ---------------------------------------------------------------------------
// Merged catalogue with the Redis-backed cache
// ---------------------------------------------------------------------------

let merged: MergedCatalogue | null = null;

const build = (version: string, shopItems: CatalogueEntry[]): MergedCatalogue => {
  const csv = getCatalogue();
  const items: CatalogueEntry[] = [...csv.items.map((i) => ({ ...i, source: "xsite" as const })), ...shopItems];
  const bySku = new Map(items.map((i) => [i.masterSku, i]));
  const haystack = new Map(csv.haystack);
  for (const i of shopItems) {
    haystack.set(i.masterSku, [i.name, i.brand, i.grade, i.size, i.subcategory, ...i.searchTokens].join(" ").toLowerCase());
  }
  const tree = csv.tree.map((c) => ({ ...c, subcategories: c.subcategories.map((s) => ({ ...s })) }));
  for (const i of shopItems) {
    let cat = tree.find((c) => c.name === i.category);
    if (!cat) tree.push((cat = { name: i.category, count: 0, subcategories: [] }));
    cat.count++;
    let sub = cat.subcategories.find((s) => s.name === i.subcategory);
    if (!sub) cat.subcategories.push((sub = { name: i.subcategory, count: 0 }));
    sub.count++;
  }
  return { version, builtAt: Date.now(), items, bySku, haystack, tree };
};

const loadShopItemsFromDb = async (): Promise<CatalogueEntry[]> => {
  await connect();
  const rows = (await CatalogueItem.find({ status: "active" }).sort({ createdAt: 1 }).lean()) as unknown as ICatalogueItem[];
  return rows.map(toEntry);
};

/** The version of the shop items, "0" before any; null when Redis is off or unreachable. */
const readVersion = () =>
  safeRedisOperation<string | null>(async () => (client ? ((await client.get(VERSION_KEY)) ?? "0") : null), null);

export const getFullCatalogue = async (): Promise<MergedCatalogue> => {
  const version = await readVersion();

  if (version !== null) {
    if (merged && merged.version === version) return merged;
    let shopItems: CatalogueEntry[] | null = null;
    const cached = await safeRedisOperation<string | null>(async () => (client ? client.get(itemsKey(version)) : null), null);
    if (cached) {
      try {
        shopItems = JSON.parse(cached) as CatalogueEntry[];
      } catch {
        shopItems = null;
      }
    }
    if (!shopItems) {
      shopItems = await loadShopItemsFromDb();
      const json = JSON.stringify(shopItems);
      await safeRedisOperation(async () => (client ? client.set(itemsKey(version), json, "EX", REDIS_ITEMS_TTL_SEC) : null), null);
    }
    merged = build(version, shopItems);
    return merged;
  }

  // No Redis: refresh this server's copy every 30 seconds
  if (merged && merged.version === "local" && Date.now() - merged.builtAt < LOCAL_TTL_MS) return merged;
  merged = build("local", await loadShopItemsFromDb());
  return merged;
};

/** Call after any change to shop items: every server rebuilds on its next request. */
export const invalidateShopItems = async () => {
  merged = null;
  await safeRedisOperation(async () => (client ? client.incr(VERSION_KEY) : null), null);
};

/** A product in the full catalogue (shop items that the super-admin hid are left out). */
export const findCatalogueItem = async (sku: unknown): Promise<CatalogueEntry | undefined> => {
  if (typeof sku !== "string") return undefined;
  return (await getFullCatalogue()).bySku.get(sku.trim().toUpperCase());
};

const SOURCE_ORDER: Record<CatalogueSource, number> = { xsite: 0, shops: 1 };

export const searchFullCatalogue = async (query: {
  category?: string | null;
  subcategory?: string | null;
  q?: string | null;
  page?: number;
  limit?: number;
}) => {
  const catalogue = await getFullCatalogue();
  const page = Math.max(1, Math.floor(query.page ?? 1));
  const limit = Math.min(200, Math.max(1, Math.floor(query.limit ?? 50)));
  const words = (query.q ?? "").toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);

  const matched = catalogue.items.filter(
    (i) =>
      (!query.category || i.category === query.category) &&
      (!query.subcategory || i.subcategory === query.subcategory) &&
      (words.length === 0 || words.every((w) => catalogue.haystack.get(i.masterSku)!.includes(w)))
  );
  // Common items, then the Xsite list, then products added by shops
  const sorted = [...matched].sort((a, b) => Number(b.core) - Number(a.core) || SOURCE_ORDER[a.source] - SOURCE_ORDER[b.source]);

  return { items: sorted.slice((page - 1) * limit, page * limit), total: sorted.length, page, limit, tree: catalogue.tree };
};

// ---------------------------------------------------------------------------
// A shop adds a product that may not be in the catalogue yet
// ---------------------------------------------------------------------------

export interface LinkResult {
  item: CatalogueEntry;
  /** true when this shop's product was new and is now in the catalogue */
  created: boolean;
}

/**
 * Finds the catalogue product a shop's own product is (same words in any order,
 * same category and unit), or adds it to the catalogue for every shop.
 * Checks the Xsite list first, then earlier shop items (including hidden ones,
 * so a hidden item isn't simply re-added).
 */
type TypedProduct = {
  name: string;
  category: string;
  subcategory?: string;
  brand?: string;
  grade?: string;
  size?: string;
  unit: MaterialUnit;
  hsn?: string;
  price: { gstRate: number };
};

/**
 * Read-only: the catalogue product a typed product is, or null with the key it
 * would be added under (used by the import preview, which must not add anything).
 */
export const matchCustomProduct = async (product: TypedProduct): Promise<{ item: CatalogueEntry | null; key: string }> => {
  const key = catalogueKey(product);
  const master = masterByKey().get(key);
  if (master) return { item: { ...master, source: "xsite" }, key };
  await connect();
  const existing = (await CatalogueItem.findOne({ normalizedKey: key }).lean()) as unknown as ICatalogueItem | null;
  return { item: existing ? toEntry(existing) : null, key };
};

export const linkCustomProduct = async (product: TypedProduct, by: { vendorId: string; loginUserId?: string }): Promise<LinkResult> => {
  const { item: found, key } = await matchCustomProduct(product);
  if (found) return { item: found, created: false };

  const data = {
    masterSku: shopSku(product, key),
    normalizedKey: key,
    name: product.name,
    category: product.category,
    subcategory: resolveSubcategory(product.category, product.subcategory),
    ...(product.brand ? { brand: product.brand } : {}),
    ...(product.grade ? { grade: product.grade } : {}),
    ...(product.size ? { size: product.size } : {}),
    unit: product.unit,
    gstRate: product.price.gstRate,
    ...(product.hsn ? { hsn: product.hsn } : {}),
    searchTokens: [],
    createdByVendorId: by.vendorId,
    ...(by.loginUserId ? { createdByLoginUserId: by.loginUserId } : {}),
  };

  try {
    const doc = await CatalogueItem.create(data);
    await invalidateShopItems();
    logger.info("Shop product added to the catalogue", { masterSku: data.masterSku, vendorId: by.vendorId, category: data.category });
    return { item: toEntry(doc.toObject()), created: true };
  } catch (error) {
    // Another shop added the same product at the same moment: use theirs
    if ((error as { code?: number })?.code === 11000) {
      const winner = (await CatalogueItem.findOne({ normalizedKey: key }).lean()) as unknown as ICatalogueItem | null;
      if (winner) return { item: toEntry(winner), created: false };
    }
    throw error;
  }
};

/** For tests: forget this server's merged copy (as if it had just started). */
export const resetCatalogueCacheForTests = () => {
  merged = null;
  masterKeys = null;
};
