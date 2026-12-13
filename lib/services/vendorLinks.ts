import { render } from "@react-email/components";
import type { ClientSession, Document, Model } from "mongoose";
import { Types } from "mongoose";
import { VendorInviteEmail } from "@/components/mail/VendorEmails";
import * as clientModels from "@/lib/models/super-admin/Client";
import { Vendor } from "@/lib/models/Xsite/Vendor";
import { VendorInvite } from "@/lib/models/Xsite/VendorInvite";
import { VendorLink, type IVendorLink } from "@/lib/models/Xsite/VendorLink";
import { cleanText } from "@/lib/services/vendorInput";
import { PushNotificationService } from "@/lib/services/pushNotificationService";
import { transporter } from "@/lib/transporter";
import { logger } from "@/lib/utils/logger";

// Builder ↔ vendor relationships (Xsite-Vendor-Plan.md step 14): favourites,
// blocking from either side, credit terms, and inviting a supplier to Xsite.
// Later steps use: blockedVendorIds (search, step 16), linkForOrder (placing an
// order, step 17) and recordReceivedOrder (receiving one, step 19).

/** Where invited suppliers get the app */
export const APP_URL =
  process.env.XSITE_APP_URL || "https://play.google.com/store/apps/details?id=com.codewithrushi.xsite";

const MAX_CREDIT_PAISE = 10_000_000_00; // ₹1 crore
const MAX_CREDIT_DAYS = 180;

// The Client model is declared without types; these are the fields read here
const { Client } = clientModels as unknown as { Client: Model<{ name?: string; phoneNumber?: string; city?: string }> };

type LeanLink = Omit<IVendorLink, keyof Document> & { _id: unknown };

const oid = (id: string | Types.ObjectId) => (typeof id === "string" ? new Types.ObjectId(id) : id);

// ─── Used by search and ordering (steps 16-19) ──────────────────────────────

/** Vendors this company must not see or order from: blocked by either side. */
export async function blockedVendorIds(clientId: string): Promise<string[]> {
  const links = (await VendorLink.find({
    clientId: oid(clientId),
    $or: [{ blockedByClient: true }, { blockedByVendor: true }],
  })
    .select("vendorId")
    .lean()) as unknown as { vendorId: unknown }[];
  return links.map((l) => String(l.vendorId));
}

/** Who, if anyone, has blocked this pair */
export async function blockBetween(vendorId: string, clientId: string): Promise<"client" | "vendor" | null> {
  const link = (await VendorLink.findOne({ vendorId: oid(vendorId), clientId: oid(clientId) })
    .select("blockedByClient blockedByVendor")
    .lean()) as { blockedByClient?: boolean; blockedByVendor?: boolean } | null;
  if (link?.blockedByVendor) return "vendor";
  if (link?.blockedByClient) return "client";
  return null;
}

/** On placing an order: makes the link if this is the pair's first order (plan step 14). */
export async function linkForOrder(vendorId: string, clientId: string, at: Date, session?: ClientSession) {
  await VendorLink.updateOne(
    { vendorId: oid(vendorId), clientId: oid(clientId) },
    { $setOnInsert: { source: "order" }, $min: { firstOrderAt: at }, $max: { lastOrderAt: at } },
    { upsert: true, session }
  );
}

/**
 * On receiving goods: adds their value (paise) to the pair's total. countOrder
 * is true only for an order's first receipt, so a short delivery received twice
 * still counts as one order.
 */
export async function recordReceivedOrder(
  vendorId: string,
  clientId: string,
  value: number,
  opts: { countOrder?: boolean } = {},
  session?: ClientSession
) {
  await VendorLink.updateOne(
    { vendorId: oid(vendorId), clientId: oid(clientId) },
    {
      $inc: { orderCount: opts.countOrder === false ? 0 : 1, totalValue: Math.max(0, Math.round(value)) },
      $setOnInsert: { source: "order" },
    },
    { upsert: true, session }
  );
}

// ─── Builder side ───────────────────────────────────────────────────────────

export type ClientLinkResult =
  | { ok: true; link: LeanLink }
  | { ok: false; status: number; message: string };

/**
 * A builder favourites / unfavourites or blocks / unblocks a vendor. Makes the
 * link if there isn't one. Only live vendors can be favourited; anyone can be
 * blocked or unfavourited.
 */
export async function setClientPreferences(input: {
  clientId: string;
  vendorId: string;
  isFavourite?: boolean;
  blocked?: boolean;
}): Promise<ClientLinkResult> {
  const vendor = (await Vendor.findById(input.vendorId).select("status").lean()) as { status: string } | null;
  if (!vendor) return { ok: false, status: 404, message: "Shop not found" };
  if (input.isFavourite && vendor.status !== "active") {
    return { ok: false, status: 409, message: "This shop isn't taking orders on Xsite right now." };
  }

  const set: Record<string, boolean> = {};
  if (input.isFavourite !== undefined) set.isFavourite = input.isFavourite;
  if (input.blocked !== undefined) {
    set.blockedByClient = input.blocked;
    // A blocked shop can't stay a favourite
    if (input.blocked) set.isFavourite = false;
  }
  if (Object.keys(set).length === 0) return { ok: false, status: 400, message: "Nothing to change" };

  const link = (await VendorLink.findOneAndUpdate(
    { vendorId: oid(input.vendorId), clientId: oid(input.clientId) },
    { $set: set, $setOnInsert: { source: input.blocked ? "block" : "favourite" } },
    { upsert: true, new: true, lean: true }
  )) as LeanLink;
  return { ok: true, link };
}

const SUPPLIER_VENDOR_FIELDS = "shopName ownerName phone address.city status ratingAvg ratingCount categories deliveryRadiusKm minOrderValue deliveryCharge";

/** A builder's suppliers (favourites first, then most recent orders) and pending invites. */
export async function listSuppliers(clientId: string) {
  const links = (await VendorLink.find({ clientId: oid(clientId) })
    .sort({ isFavourite: -1, lastOrderAt: -1, updatedAt: -1 })
    .limit(300)
    .lean()) as unknown as LeanLink[];

  const vendors = (await Vendor.find({ _id: { $in: links.map((l) => l.vendorId) } })
    .select(SUPPLIER_VENDOR_FIELDS)
    .lean()) as unknown as Record<string, any>[]; // eslint-disable-line @typescript-eslint/no-explicit-any
  const byId = new Map(vendors.map((v) => [String(v._id), v]));

  const suppliers = links
    .map((l) => {
      const v = byId.get(String(l.vendorId));
      if (!v) return null;
      return {
        linkId: String(l._id),
        vendorId: String(l.vendorId),
        shopName: v.shopName,
        ownerName: v.ownerName,
        phone: v.phone,
        city: v.address?.city ?? null,
        categories: v.categories ?? [],
        ratingAvg: v.ratingAvg ?? 0,
        ratingCount: v.ratingCount ?? 0,
        minOrderValue: v.minOrderValue ?? 0,
        deliveryCharge: v.deliveryCharge ?? 0,
        // Suspended or not yet live shops can't take orders
        available: v.status === "active" && !l.blockedByVendor,
        isFavourite: !!l.isFavourite,
        blocked: !!l.blockedByClient,
        orderCount: l.orderCount ?? 0,
        totalValue: l.totalValue ?? 0,
        lastOrderAt: l.lastOrderAt ?? null,
      };
    })
    .filter(Boolean);

  const invites = (await VendorInvite.find({ clientId: oid(clientId), status: "pending" })
    .sort({ createdAt: -1 })
    .limit(100)
    .lean()) as unknown as { _id: unknown; name: string; phone?: string; email?: string; createdAt: Date }[];

  return {
    suppliers,
    invites: invites.map((i) => ({ _id: String(i._id), name: i.name, phone: i.phone ?? null, email: i.email ?? null, createdAt: i.createdAt })),
  };
}

// ─── Invites ────────────────────────────────────────────────────────────────

export type InviteResult =
  | { ok: false; status: number; field?: "name" | "phone" | "email"; message: string }
  | {
      ok: true;
      /** "linked": the shop is already live on Xsite and is now a favourite */
      kind: "invited" | "already_invited" | "linked";
      inviteId: string | null;
      shopName?: string;
      emailSent: boolean;
      /** Ready-made message for WhatsApp / SMS from the builder's phone */
      shareText: string;
    };

const shareTextFor = (builderName: string) =>
  `${builderName} would like to order material from your shop on Xsite. Install the free Xsite app: ${APP_URL} and tap "Register as Vendor".`;

/**
 * Invites a supplier by phone and/or email. If a live shop already has that email
 * or phone, it becomes a favourite at once instead. An email is sent when one is
 * given; the app can also share shareText by WhatsApp or SMS.
 */
export async function inviteSupplier(input: {
  clientId: string;
  invitedBy: string;
  name: unknown;
  phone?: unknown;
  email?: unknown;
}): Promise<InviteResult> {
  const name = cleanText(input.name, 120);
  const phone = String(input.phone ?? "").replace(/[\s-]/g, "").replace(/^(\+91|0)/, "");
  const email = String(input.email ?? "").trim().toLowerCase();
  if (name.length < 2) return { ok: false, status: 400, field: "name", message: "Enter the supplier's shop or owner name" };
  if (phone && !/^\d{10}$/.test(phone)) return { ok: false, status: 400, field: "phone", message: "Enter a 10-digit mobile number" };
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return { ok: false, status: 400, field: "email", message: "Enter a valid email" };
  if (!phone && !email) return { ok: false, status: 400, field: "phone", message: "Enter a mobile number or an email" };

  const client = (await Client.findById(input.clientId).select("name").lean()) as { name?: string } | null;
  const builderName = client?.name?.trim() || "A builder";
  const shareText = shareTextFor(builderName);

  // Already on Xsite?
  const match: Record<string, string>[] = [];
  if (email) match.push({ email });
  if (phone) match.push({ phone });
  const existing = (await Vendor.findOne({ $or: match }).select("_id shopName status").lean()) as
    | { _id: unknown; shopName: string; status: string }
    | null;
  if (existing?.status === "active") {
    const linked = await setClientPreferences({ clientId: input.clientId, vendorId: String(existing._id), isFavourite: true });
    if (!linked.ok) return linked;
    // Step 23: the shop hears that a builder wants to order from it
    void PushNotificationService.sendToUsers(
      [String(existing._id)],
      "A builder added your shop",
      `${builderName} added ${existing.shopName} to their suppliers on Xsite.`,
      { category: "vendor_customer", side: "vendor" }
    ).catch((e) => logger.error("Invite push failed", { vendorId: String(existing._id), error: String(e) }));
    return { ok: true, kind: "linked", inviteId: null, shopName: existing.shopName, emailSent: false, shareText };
  }

  // Invited before and not joined yet: don't send again
  const pending = (await VendorInvite.findOne({ clientId: oid(input.clientId), status: "pending", $or: match })
    .select("_id")
    .lean()) as { _id: unknown } | null;
  if (pending) return { ok: true, kind: "already_invited", inviteId: String(pending._id), emailSent: false, shareText };

  const invite = await VendorInvite.create({
    clientId: input.clientId,
    invitedBy: input.invitedBy,
    name,
    ...(phone ? { phone } : {}),
    ...(email ? { email } : {}),
  });

  let emailSent = false;
  if (email) {
    try {
      const html = await render(VendorInviteEmail({ builderName, supplierName: name, appUrl: APP_URL }));
      await transporter.sendMail({
        from: `"Xsite" <${process.env.SMTP_USER}>`,
        to: email,
        subject: `${builderName} wants to order material from you on Xsite`,
        html,
      });
      emailSent = true;
      await VendorInvite.updateOne({ _id: invite._id }, { $set: { emailSentAt: new Date() } });
    } catch (error) {
      // The invite stands; the builder can still share it by WhatsApp or SMS
      logger.error("Failed to send supplier invite email", { inviteId: String(invite._id), error: String(error) });
    }
  }

  logger.info("Supplier invited", { clientId: input.clientId, inviteId: String(invite._id), byEmail: !!email, byPhone: !!phone });
  return { ok: true, kind: "invited", inviteId: String(invite._id), emailSent, shareText };
}

export async function cancelInvite(clientId: string, inviteId: string): Promise<boolean> {
  const result = await VendorInvite.updateOne(
    { _id: inviteId, clientId: oid(clientId), status: "pending" },
    { $set: { status: "cancelled" } }
  );
  return result.modifiedCount > 0;
}

/**
 * When a shop goes live: every builder who invited this email or phone gets it
 * as a favourite, and their invites are marked joined. Never throws: going live
 * must not fail because of this.
 */
export async function claimInvitesForVendor(vendor: { _id: unknown; email?: string; phone?: string }): Promise<number> {
  try {
    const match: Record<string, string>[] = [];
    if (vendor.email) match.push({ email: vendor.email.toLowerCase() });
    if (vendor.phone) match.push({ phone: vendor.phone });
    if (match.length === 0) return 0;

    const invites = (await VendorInvite.find({ status: "pending", $or: match }).select("_id clientId").lean()) as unknown as {
      _id: unknown;
      clientId: unknown;
    }[];
    for (const invite of invites) {
      await VendorLink.updateOne(
        { vendorId: vendor._id, clientId: invite.clientId },
        // A builder who blocked the shop meanwhile keeps it blocked
        { $setOnInsert: { source: "invite", isFavourite: true } },
        { upsert: true }
      );
      await VendorLink.updateOne(
        { vendorId: vendor._id, clientId: invite.clientId, blockedByClient: { $ne: true } },
        { $set: { isFavourite: true } }
      );
    }
    if (invites.length) {
      await VendorInvite.updateMany(
        { _id: { $in: invites.map((i) => i._id) } },
        { $set: { status: "joined", vendorId: vendor._id, joinedAt: new Date() } }
      );
      logger.info("Supplier invites joined", { vendorId: String(vendor._id), count: invites.length });
    }
    return invites.length;
  } catch (error) {
    logger.error("Couldn't link invites for a vendor that went live", { vendorId: String(vendor._id), error: String(error) });
    return 0;
  }
}

// ─── Vendor side ────────────────────────────────────────────────────────────

/** A vendor's customers: builders who ordered, invited them, or whom they blocked. */
export async function listCustomers(vendorId: string, q?: string) {
  const links = (await VendorLink.find({
    vendorId: oid(vendorId),
    $or: [{ firstOrderAt: { $exists: true } }, { source: "invite" }, { blockedByVendor: true }],
  })
    .sort({ lastOrderAt: -1, updatedAt: -1 })
    .limit(500)
    .lean()) as unknown as LeanLink[];

  const clients = (await Client.find({ _id: { $in: links.map((l) => l.clientId) } })
    .select("name phoneNumber city")
    .lean()) as unknown as { _id: unknown; name?: string; phoneNumber?: string; city?: string }[];
  const byId = new Map(clients.map((c) => [String(c._id), c]));

  const needle = (q ?? "").trim().toLowerCase();
  return links
    .map((l) => {
      const c = byId.get(String(l.clientId));
      return {
        linkId: String(l._id),
        clientId: String(l.clientId),
        name: c?.name ?? "Builder",
        phone: c?.phoneNumber ?? null,
        city: c?.city ?? null,
        // Never tells the vendor whether the builder blocked or favourited them
        blocked: !!l.blockedByVendor,
        invitedYou: l.source === "invite",
        orderCount: l.orderCount ?? 0,
        totalValue: l.totalValue ?? 0,
        firstOrderAt: l.firstOrderAt ?? null,
        lastOrderAt: l.lastOrderAt ?? null,
        creditLimit: l.creditLimit ?? 0,
        creditDays: l.creditDays ?? 0,
        // Unpaid amount comes with order payments (plan steps 19 and 29)
        outstanding: null as number | null,
      };
    })
    .filter((c) => !needle || c.name.toLowerCase().includes(needle) || (c.city ?? "").toLowerCase().includes(needle));
}

export type VendorTermsResult =
  | { ok: true; link: LeanLink }
  | { ok: false; status: number; field?: "creditLimit" | "creditDays"; message: string };

/** A vendor sets credit terms for a customer, or blocks / unblocks them. */
export async function setVendorTerms(input: {
  vendorId: string;
  linkId: string;
  creditLimit?: unknown;
  creditDays?: unknown;
  blocked?: unknown;
}): Promise<VendorTermsResult> {
  const set: Record<string, unknown> = {};
  if (input.creditLimit !== undefined) {
    const n = input.creditLimit === null || input.creditLimit === "" ? 0 : Number(input.creditLimit);
    if (!Number.isInteger(n) || n < 0 || n > MAX_CREDIT_PAISE) {
      return { ok: false, status: 400, field: "creditLimit", message: "Credit limit must be an amount in rupees, 0 or more" };
    }
    set.creditLimit = n;
  }
  if (input.creditDays !== undefined) {
    const n = input.creditDays === null || input.creditDays === "" ? 0 : Number(input.creditDays);
    if (!Number.isInteger(n) || n < 0 || n > MAX_CREDIT_DAYS) {
      return { ok: false, status: 400, field: "creditDays", message: `Credit days must be 0 to ${MAX_CREDIT_DAYS}` };
    }
    set.creditDays = n;
  }
  if (input.blocked !== undefined) {
    if (typeof input.blocked !== "boolean") return { ok: false, status: 400, message: "blocked must be true or false" };
    set.blockedByVendor = input.blocked;
  }
  if (Object.keys(set).length === 0) return { ok: false, status: 400, message: "Nothing to change" };

  const link = (await VendorLink.findOneAndUpdate({ _id: input.linkId, vendorId: oid(input.vendorId) }, { $set: set }, { new: true, lean: true })) as LeanLink | null;
  if (!link) return { ok: false, status: 404, message: "Customer not found" };
  return { ok: true, link };
}
