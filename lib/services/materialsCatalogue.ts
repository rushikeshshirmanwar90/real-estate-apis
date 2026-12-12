import fs from "fs";
import path from "path";
import { parseCsv } from "@/lib/utils/csv";
import type { MaterialUnit } from "@/lib/services/vendorStock";

// The Xsite materials master list (data/materials-master.csv, 2,469 products),
// read once per server process. Vendors browse it with "Add from catalogue" and
// each product they pick becomes a VendorProduct at zero stock (decision 11 Dec 2026).
// next.config.ts lists the CSV in outputFileTracingIncludes so standalone builds ship it.

export interface MasterItem {
  masterSku: string;
  name: string;
  category: string;
  subcategory: string;
  brand: string;
  grade: string;
  size: string;
  unit: MaterialUnit;
  gstRate: number;
  hsn: string;
  reorderLevel: number;
  searchTokens: string[];
  /** Everyday generic product: listed first as "Common items" */
  core: boolean;
}

interface Catalogue {
  items: MasterItem[];
  bySku: Map<string, MasterItem>;
  /** Lower-case text each item is searched by */
  haystack: Map<string, string>;
  tree: { name: string; count: number; subcategories: { name: string; count: number }[] }[];
}

const CSV_PATH = path.join(process.cwd(), "data", "materials-master.csv");

let cached: Catalogue | null = null;

const build = (text: string): Catalogue => {
  const { records } = parseCsv(text);
  const items: MasterItem[] = records.map((r) => ({
    masterSku: r.masterSku,
    name: r.name,
    category: r.category,
    subcategory: r.subcategory,
    brand: r.brand,
    grade: r.grade,
    size: r.size,
    unit: r.unit as MaterialUnit,
    gstRate: Number(r.gstRate),
    hsn: r.hsn,
    reorderLevel: Number(r.reorderLevel) || 0,
    searchTokens: r.searchTokens ? r.searchTokens.split(/\s+/).filter(Boolean) : [],
    core: r.core === "1",
  }));

  const bySku = new Map(items.map((i) => [i.masterSku, i]));
  const haystack = new Map(
    items.map((i) => [i.masterSku, [i.name, i.brand, i.grade, i.size, i.subcategory, ...i.searchTokens].join(" ").toLowerCase()])
  );

  // Categories and subcategories in the order the file lists them
  const tree: Catalogue["tree"] = [];
  for (const i of items) {
    let cat = tree.find((c) => c.name === i.category);
    if (!cat) tree.push((cat = { name: i.category, count: 0, subcategories: [] }));
    cat.count++;
    let sub = cat.subcategories.find((s) => s.name === i.subcategory);
    if (!sub) cat.subcategories.push((sub = { name: i.subcategory, count: 0 }));
    sub.count++;
  }

  return { items, bySku, haystack, tree };
};

export const getCatalogue = (): Catalogue => {
  if (!cached) cached = build(fs.readFileSync(CSV_PATH, "utf8"));
  return cached;
};

/** For tests: use this CSV text instead of the file. */
export const setCatalogueForTests = (text: string | null) => {
  cached = text === null ? null : build(text);
};

export const getMasterItem = (sku: unknown): MasterItem | undefined =>
  typeof sku === "string" ? getCatalogue().bySku.get(sku.trim().toUpperCase()) : undefined;

/** Every word typed must appear somewhere in the item ("12 mm tmt", "saria 12", "opc 53 ultratech"). */
const matchesQuery = (haystack: string, words: string[]) => words.every((w) => haystack.includes(w));

export const searchCatalogue = (query: {
  category?: string | null;
  subcategory?: string | null;
  q?: string | null;
  page?: number;
  limit?: number;
}) => {
  const { items, haystack } = getCatalogue();
  const page = Math.max(1, Math.floor(query.page ?? 1));
  const limit = Math.min(200, Math.max(1, Math.floor(query.limit ?? 50)));
  const words = (query.q ?? "").toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);

  const matched = items.filter(
    (i) =>
      (!query.category || i.category === query.category) &&
      (!query.subcategory || i.subcategory === query.subcategory) &&
      (words.length === 0 || matchesQuery(haystack.get(i.masterSku)!, words))
  );
  // Common items first, otherwise the file's order (generic before branded)
  const sorted = [...matched].sort((a, b) => Number(b.core) - Number(a.core));

  return {
    items: sorted.slice((page - 1) * limit, page * limit),
    total: sorted.length,
    page,
    limit,
  };
};
