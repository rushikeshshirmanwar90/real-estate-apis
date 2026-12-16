import { Types, type Model } from "mongoose";
import * as projectModels from "@/lib/models/Project";
import { Vendor } from "@/lib/models/Xsite/Vendor";
import { VendorLink } from "@/lib/models/Xsite/VendorLink";
import { connectionOf, type ConnectionStatus } from "@/lib/services/vendorConnection";
import { VendorProduct, type StockStatus } from "@/lib/models/Xsite/VendorProduct";
import { escapeRegex, productSearchFilter } from "@/lib/services/productSearch";
import { completedOrdersFor, isNewVendor } from "@/lib/services/vendorTrust";

// The builder side of the marketplace (Xsite-Vendor-Plan.md step 16): for one
// project site, the live vendors who deliver there plus every shop the builder is
// connected with (a shop that accepted the builder's request takes its orders
// for any site), their products and prices, and the same item compared across
// vendors. Only connected shops' products can be ordered.
//
// Q5 (default): use the site's pinned location; if the project has none, match
// vendors in the project's city. Q6 (default): builders see only In stock / Low /
// Out, never the vendor's exact quantity. Money is whole paise.

// The Projects model is declared without types; these are the fields read here
const { Projects } = projectModels as unknown as {
  Projects: Model<{ name?: string; city?: string; clientId?: unknown; latitude?: number; longitude?: number }>;
};

/** The largest delivery radius a vendor can set (Vendor.deliveryRadiusKm max) */
const MAX_RADIUS_M = 200_000;
const MAX_VENDORS = 200;
/** Products scanned per search before sorting; enough for a few nearby vendors */
const MAX_PRODUCTS_SCANNED = 600;

const STATUS_RANK: Record<StockStatus, number> = { available: 0, low: 1, out: 2 };

export interface ProjectSite {
  projectId: string;
  clientId: string;
  name: string;
  city: string | null;
  /** [longitude, latitude], or null when the site isn't pinned */
  point: [number, number] | null;
}

export interface NearbyVendor {
  vendorId: string;
  shopName: string;
  city: string | null;
  categories: string[];
  /** km from the site, 1 decimal; null when matched by city */
  distanceKm: number | null;
  deliveryRadiusKm: number;
  ratingAvg: number;
  ratingCount: number;
  minOrderValue: number;
  deliveryCharge: number;
  isFavourite: boolean;
  /** Step 25 badges and track record */
  isNew: boolean;
  gstRegistered: boolean;
  completedOrders: number;
  /** Only "connected" shops (they accepted the builder's request) can be ordered from */
  connection: ConnectionStatus;
}

export interface MarketplaceProduct {
  productId: string;
  vendorId: string;
  shopName: string;
  distanceKm: number | null;
  isFavourite: boolean;
  masterSku: string | null;
  name: string;
  category: string;
  subcategory: string | null;
  brand: string | null;
  grade: string | null;
  size: string | null;
  unit: string;
  specs: Record<string, string>;
  image: string | null;
  price: { amount: number; gstRate: number; inclGst: boolean; withGst: number; asOf: string | null };
  /** Q6: the label only */
  availability: StockStatus;
  minOrderValue: number;
  deliveryCharge: number;
  ratingAvg: number;
  ratingCount: number;
  isNew: boolean;
}

const validPoint = (lng: unknown, lat: unknown): [number, number] | null => {
  const x = Number(lng);
  const y = Number(lat);
  if (lng === null || lng === undefined || lat === null || lat === undefined) return null;
  if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > 180 || Math.abs(y) > 90) return null;
  // 0,0 is what an unset form often saves; nobody builds in the Gulf of Guinea
  if (x === 0 && y === 0) return null;
  return [x, y];
};

export async function loadProjectSite(projectId: string): Promise<ProjectSite | null> {
  const p = (await Projects.findById(projectId).select("name city clientId latitude longitude").lean()) as {
    _id: unknown;
    name?: string;
    city?: string;
    clientId?: unknown;
    latitude?: number;
    longitude?: number;
  } | null;
  if (!p) return null;
  return {
    projectId: String(p._id),
    clientId: String(p.clientId),
    name: p.name ?? "Project",
    city: p.city?.trim() || null,
    point: validPoint(p.longitude, p.latitude),
  };
}

/** Price per unit including GST, in paise */
export const priceWithGst = (price: { amount: number; gstRate: number; inclGst: boolean }) =>
  price.inclGst ? price.amount : Math.round((price.amount * (100 + price.gstRate)) / 100);

type VendorRow = {
  _id: unknown;
  location?: { coordinates?: [number, number] };
  shopName: string;
  address?: { city?: string };
  categories?: string[];
  deliveryRadiusKm?: number;
  ratingAvg?: number;
  ratingCount?: number;
  minOrderValue?: number;
  deliveryCharge?: number;
  distanceM?: number;
  liveAt?: Date;
  gstin?: string;
};

const VENDOR_FIELDS = {
  shopName: 1,
  location: 1,
  "address.city": 1,
  categories: 1,
  deliveryRadiusKm: 1,
  ratingAvg: 1,
  ratingCount: 1,
  minOrderValue: 1,
  deliveryCharge: 1,
  liveAt: 1,
  gstin: 1,
};

/**
 * Live vendors who deliver to this site, without any blocked by either side.
 * Favourites first, then nearest. "needs_location" when the site has neither a
 * pin nor a city.
 */
/** Straight-line km between two [lng, lat] points */
const kmBetween = (a: [number, number], b: [number, number]) => {
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b[1] - a[1]);
  const dLng = rad(b[0] - a[0]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(h));
};

export async function nearbyVendors(
  site: ProjectSite,
  opts: { category?: string | null } = {}
): Promise<{ ok: true; vendors: NearbyVendor[]; matchedBy: "distance" | "city" | "connected" } | { ok: false; reason: "needs_location" }> {
  const links = (await VendorLink.find({ clientId: new Types.ObjectId(site.clientId) })
    .select("vendorId isFavourite blockedByClient blockedByVendor status source")
    .lean()) as unknown as {
    vendorId: unknown;
    isFavourite?: boolean;
    blockedByClient?: boolean;
    blockedByVendor?: boolean;
    status?: ConnectionStatus;
    source?: string;
  }[];
  const blocked = links.filter((l) => l.blockedByClient || l.blockedByVendor).map((l) => l.vendorId);
  const favourites = new Set(links.filter((l) => l.isFavourite).map((l) => String(l.vendorId)));
  const connections = new Map(links.map((l) => [String(l.vendorId), connectionOf(l)]));

  // Shops on hold after builder reports are hidden until the super-admin reviews them (step 25)
  const filter: Record<string, unknown> = { status: "active", reportHoldAt: { $exists: false } };
  if (blocked.length) filter._id = { $nin: blocked };
  if (opts.category) filter.categories = opts.category;

  let rows: VendorRow[];
  let matchedBy: "distance" | "city" | "connected";
  if (site.point) {
    matchedBy = "distance";
    rows = (await Vendor.aggregate([
      {
        $geoNear: {
          near: { type: "Point", coordinates: site.point },
          distanceField: "distanceM",
          maxDistance: MAX_RADIUS_M,
          spherical: true,
          query: filter,
        },
      },
      // Only vendors whose own delivery radius reaches the site
      { $match: { $expr: { $lte: ["$distanceM", { $multiply: [{ $ifNull: ["$deliveryRadiusKm", 0] }, 1000] }] } } },
      { $limit: MAX_VENDORS },
      { $project: { ...VENDOR_FIELDS, distanceM: 1 } },
    ])) as VendorRow[];
  } else if (site.city) {
    matchedBy = "city";
    rows = (await Vendor.find({ ...filter, "address.city": { $regex: `^${escapeRegex(site.city)}$`, $options: "i" } })
      .select(Object.keys(VENDOR_FIELDS).join(" "))
      .limit(MAX_VENDORS)
      .lean()) as unknown as VendorRow[];
  } else {
    // No pin and no city: only shops already connected with the builder
    matchedBy = "connected";
    rows = [];
  }

  // Shops that accepted this builder take its orders for any site, even outside
  // their delivery radius or city
  const found = new Set(rows.map((v) => String(v._id)));
  const connectedIds = [...connections].filter(([id, c]) => c === "connected" && !found.has(id)).map(([id]) => new Types.ObjectId(id));
  if (connectedIds.length) {
    const extra = (await Vendor.find({ ...filter, _id: { $in: connectedIds, ...(blocked.length ? { $nin: blocked } : {}) } })
      .select(Object.keys(VENDOR_FIELDS).join(" "))
      .lean()) as unknown as VendorRow[];
    for (const v of extra) {
      const coords = v.location?.coordinates;
      rows.push({ ...v, ...(site.point && coords ? { distanceM: kmBetween(site.point, coords) * 1000 } : {}) });
    }
  }
  if (matchedBy === "connected" && rows.length === 0) return { ok: false, reason: "needs_location" };

  const completed = await completedOrdersFor(rows.map((v) => String(v._id)));
  const vendors = rows.map((v) => ({
    vendorId: String(v._id),
    shopName: v.shopName,
    city: v.address?.city ?? null,
    categories: v.categories ?? [],
    distanceKm: typeof v.distanceM === "number" ? Math.round(v.distanceM / 100) / 10 : null,
    deliveryRadiusKm: v.deliveryRadiusKm ?? 0,
    ratingAvg: v.ratingAvg ?? 0,
    ratingCount: v.ratingCount ?? 0,
    minOrderValue: v.minOrderValue ?? 0,
    deliveryCharge: v.deliveryCharge ?? 0,
    isFavourite: favourites.has(String(v._id)),
    isNew: isNewVendor(v.liveAt),
    gstRegistered: !!v.gstin,
    completedOrders: completed.get(String(v._id)) ?? 0,
    connection: connections.get(String(v._id)) ?? ("none" as const),
  }));
  // Connected shops first (they can be ordered from), then favourites, then nearest
  vendors.sort(
    (a, b) =>
      Number(b.connection === "connected") - Number(a.connection === "connected") ||
      Number(b.isFavourite) - Number(a.isFavourite) ||
      (a.distanceKm ?? 0) - (b.distanceKm ?? 0) ||
      a.shopName.localeCompare(b.shopName)
  );
  return { ok: true, vendors, matchedBy };
}

type ProductRow = {
  _id: unknown;
  vendorId: unknown;
  masterSku?: string;
  name: string;
  category: string;
  subcategory?: string;
  brand?: string;
  grade?: string;
  size?: string;
  unit: string;
  specs?: Record<string, string>;
  images?: { url: string }[];
  price: { amount: number; gstRate: number; inclGst: boolean; asOf?: Date };
  status: StockStatus;
};

// Never qtyOnHand / qtyReserved (Q6)
const PRODUCT_FIELDS = "vendorId masterSku name category subcategory brand grade size unit specs images price status";

const toMarketplaceProduct = (p: ProductRow, v: NearbyVendor): MarketplaceProduct => ({
  productId: String(p._id),
  vendorId: v.vendorId,
  shopName: v.shopName,
  distanceKm: v.distanceKm,
  isFavourite: v.isFavourite,
  masterSku: p.masterSku ?? null,
  name: p.name,
  category: p.category,
  subcategory: p.subcategory ?? null,
  brand: p.brand ?? null,
  grade: p.grade ?? null,
  size: p.size ?? null,
  unit: p.unit,
  specs: p.specs ?? {},
  image: p.images?.[0]?.url ?? null,
  price: {
    amount: p.price.amount,
    gstRate: p.price.gstRate,
    inclGst: !!p.price.inclGst,
    withGst: priceWithGst(p.price),
    asOf: p.price.asOf ? new Date(p.price.asOf).toISOString() : null,
  },
  availability: p.status,
  minOrderValue: v.minOrderValue,
  deliveryCharge: v.deliveryCharge,
  ratingAvg: v.ratingAvg,
  ratingCount: v.ratingCount,
  isNew: v.isNew,
});

/** Shops the builder may order from: they accepted its request */
export const orderableVendors = (vendors: NearbyVendor[]) => vendors.filter((v) => v.connection === "connected");

/**
 * Active, priced, in-stock products of these vendors' connected shops.
 * Unpriced products can't be ordered, products of shops not connected yet
 * can't either, and a product whose free stock is 0 is hidden until the shop
 * adds stock: all three are left out.
 */
async function productsOf(all: NearbyVendor[], extra: Record<string, unknown>): Promise<MarketplaceProduct[]> {
  const vendors = orderableVendors(all);
  if (vendors.length === 0) return [];
  const byId = new Map(vendors.map((v) => [v.vendorId, v]));
  const rows = (await VendorProduct.find({
    vendorId: { $in: vendors.map((v) => new Types.ObjectId(v.vendorId)) },
    isActive: true,
    "price.amount": { $type: "number" },
    status: { $ne: "out" },
    ...extra,
  })
    .select(PRODUCT_FIELDS)
    .limit(MAX_PRODUCTS_SCANNED)
    .lean()) as unknown as ProductRow[];
  return rows
    .map((p) => {
      const v = byId.get(String(p.vendorId));
      return v ? toMarketplaceProduct(p, v) : null;
    })
    .filter((p): p is MarketplaceProduct => p !== null);
}

/**
 * Products near the site: in stock first, then favourite shops, then nearest,
 * then cheapest. One vendor only when vendorId is given.
 */
export async function searchProducts(
  vendors: NearbyVendor[],
  opts: { q?: string | null; category?: string | null; vendorId?: string | null; page?: number; limit?: number }
) {
  const page = Math.max(1, opts.page ?? 1);
  const limit = Math.min(50, Math.max(1, opts.limit ?? 20));
  const scope = opts.vendorId ? vendors.filter((v) => v.vendorId === opts.vendorId) : vendors;

  const extra: Record<string, unknown> = {};
  if (opts.category) extra.category = opts.category;
  const search = productSearchFilter(opts.q ?? "");
  if (search) Object.assign(extra, search);

  const all = await productsOf(scope, extra);
  all.sort(
    (a, b) =>
      STATUS_RANK[a.availability] - STATUS_RANK[b.availability] ||
      Number(b.isFavourite) - Number(a.isFavourite) ||
      (a.distanceKm ?? 0) - (b.distanceKm ?? 0) ||
      a.price.withGst - b.price.withGst
  );
  const start = (page - 1) * limit;
  return {
    products: all.slice(start, start + limit),
    page,
    limit,
    total: all.length,
    hasMore: start + limit < all.length,
  };
}

/** The same master item from every nearby vendor that has it in stock: cheapest first. */
export async function compareItem(vendors: NearbyVendor[], masterSku: string) {
  const offers = await productsOf(vendors, { masterSku: masterSku.trim().toUpperCase() });
  offers.sort(
    (a, b) =>
      Number(a.availability === "out") - Number(b.availability === "out") ||
      a.price.withGst - b.price.withGst ||
      (a.distanceKm ?? 0) - (b.distanceKm ?? 0)
  );
  const inStock = offers.filter((o) => o.availability !== "out").map((o) => o.price.withGst);
  return {
    masterSku: masterSku.trim().toUpperCase(),
    name: offers[0]?.name ?? null,
    unit: offers[0]?.unit ?? null,
    offers,
    lowest: inStock.length ? Math.min(...inStock) : null,
    highest: inStock.length ? Math.max(...inStock) : null,
  };
}
