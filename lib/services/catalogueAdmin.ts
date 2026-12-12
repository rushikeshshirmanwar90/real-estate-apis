import connect from "@/lib/db";
import { CatalogueItem, type ICatalogueItem } from "@/lib/models/Xsite/CatalogueItem";
import { Vendor } from "@/lib/models/Xsite/Vendor";
import { VendorProduct } from "@/lib/models/Xsite/VendorProduct";
import { catalogueKey, findMasterByKey, invalidateShopItems, resolveSubcategory } from "@/lib/services/catalogue";
import { cleanText } from "@/lib/services/vendorInput";
import { VENDOR_CATEGORIES } from "@/lib/services/vendorService";
import { GST_RATES } from "@/lib/services/vendorStock";

// Super-admin control of products shops added to the catalogue (decision 12 Dec
// 2026): they go live for every shop at once, so the super-admin can correct a
// name or category, or hide one. Corrections reach every shop that sells it.

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

const toRow = (i: ICatalogueItem, extra: { shopName?: string | null; shopsSelling?: number }) => ({
  masterSku: i.masterSku,
  name: i.name,
  category: i.category,
  subcategory: i.subcategory,
  brand: i.brand ?? null,
  grade: i.grade ?? null,
  size: i.size ?? null,
  unit: i.unit,
  gstRate: i.gstRate,
  hsn: i.hsn ?? null,
  status: i.status,
  createdByVendorId: String(i.createdByVendorId),
  createdByShop: extra.shopName ?? null,
  shopsSelling: extra.shopsSelling ?? 0,
  createdAt: i.createdAt,
  updatedAt: i.updatedAt,
});

export const listShopItems = async (query: { status?: string | null; q?: string | null; page?: number; limit?: number }) => {
  await connect();
  const page = Math.max(1, Math.floor(query.page ?? 1));
  const limit = Math.min(100, Math.max(1, Math.floor(query.limit ?? 50)));
  const filter: Record<string, unknown> = {};
  if (query.status === "active" || query.status === "hidden") filter.status = query.status;
  const q = query.q?.trim().slice(0, 100);
  if (q) {
    const rx = { $regex: escapeRegex(q), $options: "i" };
    filter.$or = [{ name: rx }, { brand: rx }, { masterSku: rx }, { category: rx }];
  }

  const [rows, total] = await Promise.all([
    CatalogueItem.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    CatalogueItem.countDocuments(filter),
  ]);
  const items = rows as unknown as ICatalogueItem[];

  const [vendors, usage] = await Promise.all([
    Vendor.find({ _id: { $in: items.map((i) => i.createdByVendorId) } }).select("shopName").lean(),
    VendorProduct.aggregate<{ _id: string; shops: number }>([
      { $match: { masterSku: { $in: items.map((i) => i.masterSku) }, isActive: true } },
      { $group: { _id: "$masterSku", shops: { $sum: 1 } } },
    ]),
  ]);
  const shopNames = new Map((vendors as unknown as { _id: unknown; shopName: string }[]).map((v) => [String(v._id), v.shopName]));
  const selling = new Map(usage.map((u) => [u._id, u.shops]));

  return {
    items: items.map((i) => toRow(i, { shopName: shopNames.get(String(i.createdByVendorId)), shopsSelling: selling.get(i.masterSku) ?? 0 })),
    total,
    page,
    limit,
  };
};

export type UpdateResult =
  | { ok: true; item: ReturnType<typeof toRow>; message: string }
  | { ok: false; status: number; field?: string; message: string };

const IDENTITY = ["name", "category", "subcategory", "brand", "grade", "size"] as const;

/**
 * { action?: "hide" | "show", name?, category?, subcategory?, brand?, grade?, size?, gstRate?, hsn? }
 * The unit can't change: shops hold stock in it.
 */
export const updateShopItem = async (sku: string, body: Record<string, unknown>): Promise<UpdateResult> => {
  await connect();
  const item = await CatalogueItem.findOne({ masterSku: sku.trim().toUpperCase() });
  if (!item) return { ok: false, status: 404, message: "Catalogue product not found" };

  if (has(body, "unit")) return { ok: false, status: 400, field: "unit", message: "The unit can't change: shops hold stock in it" };
  if (has(body, "action") && body.action !== "hide" && body.action !== "show") {
    return { ok: false, status: 400, field: "action", message: 'action must be "hide" or "show"' };
  }

  const set: Record<string, unknown> = {};
  const unset: string[] = [];

  if (has(body, "name")) {
    const name = cleanText(body.name, 160);
    if (name.length < 2) return { ok: false, status: 400, field: "name", message: "Enter the product name" };
    set.name = name;
  }
  if (has(body, "category")) {
    if (!(VENDOR_CATEGORIES as readonly string[]).includes(String(body.category))) {
      return { ok: false, status: 400, field: "category", message: "Choose one of the product categories" };
    }
    set.category = body.category;
  }
  const category = (set.category as string | undefined) ?? item.category;
  if (has(body, "subcategory") || set.category) {
    set.subcategory = resolveSubcategory(category, (body.subcategory as string | undefined) ?? item.subcategory);
  }
  for (const f of ["brand", "grade", "size"] as const) {
    if (!has(body, f)) continue;
    const value = cleanText(body[f], 80);
    if (value) set[f] = value;
    else unset.push(f);
  }
  if (has(body, "gstRate")) {
    const rate = Number(body.gstRate);
    if (!(GST_RATES as readonly number[]).includes(rate)) {
      return { ok: false, status: 400, field: "gstRate", message: `GST rate must be one of ${GST_RATES.join(", ")}%` };
    }
    set.gstRate = rate;
  }
  if (has(body, "hsn")) {
    const hsn = String(body.hsn ?? "").replace(/\s/g, "");
    if (hsn && !/^\d{4,8}$/.test(hsn)) return { ok: false, status: 400, field: "hsn", message: "HSN must be 4 to 8 digits" };
    if (hsn) set.hsn = hsn;
    else unset.push("hsn");
  }

  // Changing what the product is: it must not become a duplicate of another one
  const identityChanged = IDENTITY.some((f) => has(set, f) || unset.includes(f));
  if (identityChanged) {
    const next = {
      category,
      unit: item.unit,
      name: (set.name as string) ?? item.name,
      brand: unset.includes("brand") ? undefined : ((set.brand as string) ?? item.brand),
      grade: unset.includes("grade") ? undefined : ((set.grade as string) ?? item.grade),
      size: unset.includes("size") ? undefined : ((set.size as string) ?? item.size),
    };
    const key = catalogueKey(next);
    const master = findMasterByKey(key);
    if (master) {
      return { ok: false, status: 409, field: "name", message: `That's the Xsite catalogue product "${master.name}" (${master.masterSku})` };
    }
    const other = await CatalogueItem.exists({ normalizedKey: key, _id: { $ne: item._id } });
    if (other) return { ok: false, status: 409, field: "name", message: "Another shop product already has these details" };
    set.normalizedKey = key;
  }

  if (body.action === "hide") set.status = "hidden";
  if (body.action === "show") set.status = "active";
  if (Object.keys(set).length === 0 && unset.length === 0) return { ok: false, status: 400, message: "Nothing to update" };

  for (const [path, value] of Object.entries(set)) item.set(path, value);
  for (const path of unset) item.set(path, undefined);
  try {
    await item.save();
  } catch (error) {
    if ((error as { code?: number })?.code === 11000) {
      return { ok: false, status: 409, field: "name", message: "Another shop product already has these details" };
    }
    throw error;
  }

  // Every shop selling it shows the corrected details
  const propagate: Record<string, unknown> = {};
  for (const f of IDENTITY) if (has(set, f)) propagate[f] = set[f];
  const propagateUnset = unset.filter((f) => (IDENTITY as readonly string[]).includes(f));
  if (Object.keys(propagate).length || propagateUnset.length) {
    await VendorProduct.updateMany(
      { masterSku: item.masterSku },
      {
        ...(Object.keys(propagate).length ? { $set: propagate } : {}),
        ...(propagateUnset.length ? { $unset: Object.fromEntries(propagateUnset.map((f) => [f, 1])) } : {}),
      }
    );
  }

  await invalidateShopItems();
  const message = body.action === "hide" ? "Hidden from the catalogue" : body.action === "show" ? "Back in the catalogue" : "Catalogue product updated";
  return { ok: true, item: toRow(item.toObject() as ICatalogueItem, {}), message };
};
