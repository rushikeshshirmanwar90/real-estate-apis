import { Client } from "@/lib/models/super-admin/Client";
import { Vendor } from "@/lib/models/Xsite/Vendor";
import type { IVendorLink } from "@/lib/models/Xsite/VendorLink";

// How a VendorLink is shown to each side (Xsite-Vendor-Plan.md step 14).
// A shop never sees the builder's block or favourite; a builder never sees the
// shop's block or the credit the shop gives other builders.

export type LeanLink = Pick<
  IVendorLink,
  | "status" | "blockedByClient" | "blockedByVendor" | "isFavourite" | "creditLimit" | "creditDays" | "source"
  | "firstOrderAt" | "lastOrderAt" | "orderCount" | "totalValue" | "createdAt"
> & { _id: unknown; vendorId: unknown; clientId: unknown };

type LeanVendor = {
  _id: unknown;
  shopName: string;
  phone?: string;
  address?: { city?: string; state?: string };
  categories?: string[];
  status?: string;
  deliveryRadiusKm?: number;
  minOrderValue?: number;
  deliveryCharge?: number;
};

type LeanClient = { _id: unknown; name?: string; city?: string; state?: string; phoneNumber?: number | string };

const byId = <T extends { _id: unknown }>(rows: T[]) => new Map(rows.map((r) => [String(r._id), r]));

/** Builder's "My suppliers" rows */
export const supplierRows = async (links: LeanLink[]) => {
  const vendors = (await Vendor.find({ _id: { $in: links.map((l) => l.vendorId) } })
    .select("shopName phone address.city address.state categories status deliveryRadiusKm minOrderValue deliveryCharge")
    .lean()) as unknown as LeanVendor[];
  const shops = byId(vendors);
  return links
    .filter((l) => shops.has(String(l.vendorId)))
    .map((l) => {
      const v = shops.get(String(l.vendorId))!;
      return {
        _id: String(l._id),
        vendorId: String(l.vendorId),
        shopName: v.shopName,
        phone: v.phone ?? null,
        city: v.address?.city ?? null,
        state: v.address?.state ?? null,
        categories: v.categories ?? [],
        /** false while the shop is suspended or not live */
        takingOrders: v.status === "active",
        deliveryRadiusKm: v.deliveryRadiusKm ?? null,
        minOrderValue: v.minOrderValue ?? 0,
        deliveryCharge: v.deliveryCharge ?? 0,
        isFavourite: !!l.isFavourite,
        blocked: !!l.blockedByClient,
        source: l.source,
        orderCount: l.orderCount ?? 0,
        totalValue: l.totalValue ?? 0,
        lastOrderAt: l.lastOrderAt ?? null,
      };
    });
};

/** Shop's Customers tab rows */
export const customerRows = async (links: LeanLink[]) => {
  const clients = (await Client.find({ _id: { $in: links.map((l) => l.clientId) } })
    .select("name city state phoneNumber")
    .lean()) as unknown as LeanClient[];
  const builders = byId(clients);
  return links
    .filter((l) => builders.has(String(l.clientId)))
    .map((l) => {
      const c = builders.get(String(l.clientId))!;
      return {
        _id: String(l._id),
        clientId: String(l.clientId),
        name: c.name ?? "Builder",
        city: c.city ?? null,
        phone: c.phoneNumber != null ? String(c.phoneNumber) : null,
        /** "invite": they invited the shop and haven't ordered yet */
        source: l.source,
        orderCount: l.orderCount ?? 0,
        totalValue: l.totalValue ?? 0,
        /** paise; payments arrive with orders (Phase 3), 0 until then */
        outstanding: 0,
        creditLimit: l.creditLimit ?? 0,
        creditDays: l.creditDays ?? 0,
        blocked: !!l.blockedByVendor,
        firstOrderAt: l.firstOrderAt ?? null,
        lastOrderAt: l.lastOrderAt ?? null,
        since: l.createdAt ?? null,
      };
    });
};
