import { readFileSync } from "fs";
import path from "path";
import type { ProductUnit } from "@/lib/models/Xsite/VendorProduct";
import { normalizeUnit, parseSearchTokens, toNumber } from "@/lib/services/vendorProductInput";
import { parseCsv } from "@/lib/utils/csv";

// The materials master list (data/materials-master.csv): the items a vendor can
// add in one tap instead of typing them (Xsite-Vendor-Plan.md step 11).
// Columns: masterSku,name,category,subcategory,brand,grade,size,unit,price,
// gstRate,hsn,qtyOnHand,reorderLevel,searchTokens,core
// "core" marks the everyday items most shops stock; a new vendor's pre-filled
// list starts from those. Read once per server process.

export interface MasterItem {
  masterSku: string;
  name: string;
  category: string;
  subcategory?: string;
  brand?: string;
  grade?: string;
  size?: string;
  unit: ProductUnit;
  gstRate: number;
  hsn?: string;
  reorderLevel: number;
  searchTokens: string[];
  core: boolean;
}

const MASTER_FILE = path.join(process.cwd(), "data", "materials-master.csv");

let cache: { items: MasterItem[]; bySku: Map<string, MasterItem> } | null = null;

/** Turns master CSV text into items. Rows with an unknown unit or no name are skipped. */
export const parseMasterCsv = (text: string): MasterItem[] => {
  const { records } = parseCsv(text);
  const items: MasterItem[] = [];
  for (const r of records) {
    const unit = normalizeUnit(r.unit);
    const sku = (r.masterSku || "").trim().toUpperCase();
    if (!sku || !r.name || !unit) continue;
    const opt = (v: string | undefined) => (v && v.trim() ? v.trim() : undefined);
    items.push({
      masterSku: sku,
      name: r.name.trim(),
      category: r.category.trim(),
      subcategory: opt(r.subcategory),
      brand: opt(r.brand),
      grade: opt(r.grade),
      size: opt(r.size),
      unit,
      gstRate: toNumber(r.gstRate) ?? 18,
      hsn: opt(r.hsn),
      reorderLevel: Math.max(0, toNumber(r.reorderLevel) ?? 0),
      searchTokens: parseSearchTokens(r.searchTokens ?? "") ?? [],
      core: r.core === "1" || r.core?.toLowerCase() === "true",
    });
  }
  return items;
};

const load = () => {
  if (!cache) {
    const items = parseMasterCsv(readFileSync(MASTER_FILE, "utf8"));
    cache = { items, bySku: new Map(items.map((i) => [i.masterSku, i])) };
  }
  return cache;
};

export const masterItems = (): MasterItem[] => load().items;

export const masterItemBySku = (sku: string): MasterItem | undefined => load().bySku.get(sku.trim().toUpperCase());

/** Tests only: use this list instead of the file. */
export const setMasterItemsForTests = (items: MasterItem[] | null) => {
  cache = items ? { items, bySku: new Map(items.map((i) => [i.masterSku, i])) } : null;
};

/** The fields a new product copies from a master item */
export const masterDefaults = (item: MasterItem) => ({
  masterSku: item.masterSku,
  name: item.name,
  category: item.category,
  subcategory: item.subcategory,
  brand: item.brand,
  grade: item.grade,
  size: item.size,
  unit: item.unit,
  hsn: item.hsn,
  reorderLevel: item.reorderLevel,
  searchTokens: item.searchTokens,
  price: { gstRate: item.gstRate, inclGst: false },
});

/** Search the master list: every word must appear in name, brand, grade, size, subcategory or search words. */
export const searchMaster = (opts: { q?: string; category?: string; coreOnly?: boolean }): MasterItem[] => {
  const words = (opts.q ?? "").toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6);
  return masterItems().filter((item) => {
    if (opts.category && item.category !== opts.category) return false;
    if (opts.coreOnly && !item.core) return false;
    if (words.length === 0) return true;
    const hay = [item.name, item.brand, item.grade, item.size, item.subcategory, ...item.searchTokens]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return words.every((w) => hay.includes(w));
  });
};
