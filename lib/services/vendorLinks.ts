import { render } from "@react-email/components";
import type { ClientSession, Document, Model } from "mongoose";
import { Types } from "mongoose";
import { VendorInviteEmail } from "@/components/mail/VendorEmails";
import * as clientModels from "@/lib/models/super-admin/Client";
import { Vendor } from "@/lib/models/Xsite/Vendor";
import { VendorInvite } from "@/lib/models/Xsite/VendorInvite";
import { VendorLink, type IVendorLink } from "@/lib/models/Xsite/VendorLink";
import { CONNECTION_FIELDS, connectionOf, OPEN_REQUEST, type ConnectionStatus } from "@/lib/services/vendorConnection";
import { escapeRegex } from "@/lib/services/productSearch";
import { cleanText } from "@/lib/services/vendorInput";
import { isNewVendor } from "@/lib/services/vendorTrust";
import { PushNotificationService } from "@/lib/services/pushNotificationService";
import { customerBalances, supplierBalances } from "@/lib/services/vendorPayments";
import { transporter } from "@/lib/transporter";
import { logger } from "@/lib/utils/logger";

// Builder ↔ vendor relationships (Xsite-Vendor-Plan.md step 14): connecting
// (request, accept, decline), favourites, blocking from either side, credit
// terms, and inviting a supplier to Xsite. Later steps use: blockedVendorIds
// (search, step 16), connectionBetween and linkForOrder (placing an order,
// step 17) and recordReceivedOrder (receiving one, step 19).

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

/** none / requested / connected / declined: only "connected" may order. */
export async function connectionBetween(vendorId: string, clientId: string): Promise<ConnectionStatus> {
  const link = (await VendorLink.findOne({ vendorId: oid(vendorId), clientId: oid(clientId) })
    .select(CONNECTION_FIELDS)
    .lean()) as { status?: ConnectionStatus; source?: string } | null;
  return connectionOf(link);
}

/** Why an order to an unconnected shop is refused, for the app (code "not_connected") */
export const notConnectedMessage = (connection: ConnectionStatus) =>
  connection === "requested"
    ? "Your request is waiting for this shop to accept. You can order once they do."
    : connection === "declined"
      ? "This shop declined your request. Send a new request from Vendors to order from them."
      : "Connect with this shop first: send a request from Vendors and order once they accept.";

/** On placing an order: makes the link if this is the pair's first order (plan step 14). */
export async function linkForOrder(vendorId: string, clientId: string, at: Date, session?: ClientSession) {
  await VendorLink.updateOne(
    { vendorId: oid(vendorId), clientId: oid(clientId) },
    { $setOnInsert: { source: "order", status: "none" }, $min: { firstOrderAt: at }, $max: { lastOrderAt: at } },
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
      $setOnInsert: { source: "order", status: "none" },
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
    // Favouriting or blocking never connects a pair: only the shop's accept does
    { $set: set, $setOnInsert: { source: input.blocked ? "block" : "favourite", status: "none" } },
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
  const balances = await supplierBalances(clientId);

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
        // Orders need "connected": the shop accepted the builder's request
        connection: connectionOf(l as { status?: ConnectionStatus }),
        requestedAt: l.requestedAt ?? null,
        isFavourite: !!l.isFavourite,
        blocked: !!l.blockedByClient,
        orderCount: l.orderCount ?? 0,
        totalValue: l.totalValue ?? 0,
        lastOrderAt: l.lastOrderAt ?? null,
        // paise: billed for what arrived, paid, and still owed
        billed: balances.get(String(l.vendorId))?.billed ?? 0,
        paid: balances.get(String(l.vendorId))?.paid ?? 0,
        due: balances.get(String(l.vendorId))?.due ?? 0,
      };
    })
    .filter(Boolean);
  const owing = suppliers.filter((s) => s!.due > 0);

  const invites = (await VendorInvite.find({ clientId: oid(clientId), status: "pending" })
    .sort({ createdAt: -1 })
    .limit(100)
    .lean()) as unknown as { _id: unknown; name: string; phone?: string; email?: string; createdAt: Date }[];

  return {
    suppliers,
    totals: { due: owing.reduce((sum, s) => sum + s!.due, 0), shopsOwed: owing.length },
    invites: invites.map((i) => ({ _id: String(i._id), name: i.name, phone: i.phone ?? null, email: i.email ?? null, createdAt: i.createdAt })),
  };
}

// ─── Connecting (builder sends a request, the shop accepts) ─────────────────

/** A declined builder can ask again after this long, so a shop isn't pestered */
export const REQUEST_AGAIN_AFTER_MS = 24 * 60 * 60 * 1000;

const SEARCH_LIMIT = 30;

const SEARCH_VENDOR_FIELDS =
  "shopName ownerName phone address categories ratingAvg ratingCount gstin liveAt deliveryRadiusKm minOrderValue deliveryCharge";

type SearchVendor = {
  _id: unknown;
  shopName: string;
  ownerName?: string;
  phone?: string;
  address?: { line?: string; city?: string; state?: string; pincode?: string };
  categories?: string[];
  ratingAvg?: number;
  ratingCount?: number;
  gstin?: string;
  liveAt?: Date;
  deliveryRadiusKm?: number;
  minOrderValue?: number;
  deliveryCharge?: number;
};

/**
 * Live shops whose name, owner, address, city or pin code contains q, for a
 * builder looking for a shop to connect with. Shops blocked by either side
 * and shops on hold after reports are left out. The phone number is only
 * given once the pair is connected.
 */
export async function searchShops(clientId: string, q: string) {
  const needle = q.trim().slice(0, 80);
  if (needle.length < 2) return [];

  const links = (await VendorLink.find({ clientId: oid(clientId) })
    .select("vendorId status source isFavourite blockedByClient blockedByVendor requestedAt respondedAt createdAt")
    .lean()) as unknown as (Pick<LeanLink, "vendorId" | "isFavourite" | "blockedByClient" | "blockedByVendor" | "requestedAt" | "respondedAt"> & {
    status?: ConnectionStatus;
  })[];
  const byVendor = new Map(links.map((l) => [String(l.vendorId), l]));
  const blocked = links.filter((l) => l.blockedByClient || l.blockedByVendor).map((l) => l.vendorId);

  const rx = { $regex: escapeRegex(needle), $options: "i" };
  const or: Record<string, unknown>[] = [
    { shopName: rx },
    { ownerName: rx },
    { "address.line": rx },
    { "address.city": rx },
    { "address.pincode": rx },
  ];
  const vendors = (await Vendor.find({
    status: "active",
    reportHoldAt: { $exists: false },
    ...(blocked.length ? { _id: { $nin: blocked } } : {}),
    $or: or,
  })
    .select(SEARCH_VENDOR_FIELDS)
    .sort({ shopName: 1 })
    .limit(SEARCH_LIMIT)
    .lean()) as unknown as SearchVendor[];

  const rank: Record<ConnectionStatus, number> = { connected: 0, requested: 1, none: 2, declined: 3 };
  return vendors
    .map((v) => {
      const link = byVendor.get(String(v._id));
      const connection = connectionOf(link as { status?: ConnectionStatus; source?: string } | undefined);
      return {
        vendorId: String(v._id),
        shopName: v.shopName,
        ownerName: v.ownerName ?? null,
        // Contact details only once the shop has accepted
        phone: connection === "connected" ? (v.phone ?? null) : null,
        address: {
          line: v.address?.line ?? "",
          city: v.address?.city ?? "",
          state: v.address?.state ?? "",
          pincode: v.address?.pincode ?? "",
        },
        categories: v.categories ?? [],
        ratingAvg: v.ratingAvg ?? 0,
        ratingCount: v.ratingCount ?? 0,
        gstRegistered: !!v.gstin,
        isNew: isNewVendor(v.liveAt),
        deliveryRadiusKm: v.deliveryRadiusKm ?? 0,
        minOrderValue: v.minOrderValue ?? 0,
        deliveryCharge: v.deliveryCharge ?? 0,
        isFavourite: !!link?.isFavourite,
        connection,
        requestedAt: link?.requestedAt ?? (connection === "requested" ? ((link as { createdAt?: Date } | undefined)?.createdAt ?? null) : null),
        respondedAt: link?.respondedAt ?? null,
      };
    })
    .sort((a, b) => rank[a.connection] - rank[b.connection] || a.shopName.localeCompare(b.shopName));
}

export type ConnectResult =
  | { ok: true; connection: ConnectionStatus; message: string; already: boolean }
  | { ok: false; status: number; message: string; code?: string };

/**
 * A builder's owner or admin asks a live shop to connect. Safe to repeat: an
 * open request or an existing connection is returned as is. After a decline the
 * builder can ask again once REQUEST_AGAIN_AFTER_MS has passed. The shop gets a
 * push to accept or decline.
 */
export async function requestConnection(input: {
  clientId: string;
  vendorId: string;
  byUserId: string;
  byName: string;
  note?: unknown;
  now?: Date;
}): Promise<ConnectResult> {
  const now = input.now ?? new Date();
  const note = cleanText(input.note, 300);
  const vendor = (await Vendor.findById(input.vendorId).select("shopName status reportHoldAt").lean()) as
    | { shopName: string; status: string; reportHoldAt?: Date }
    | null;
  if (!vendor) return { ok: false, status: 404, message: "Shop not found" };
  if (vendor.status !== "active" || vendor.reportHoldAt) {
    return { ok: false, status: 409, message: "This shop isn't taking orders on Xsite right now.", code: "vendor_unavailable" };
  }

  const existing = (await VendorLink.findOne({ vendorId: oid(input.vendorId), clientId: oid(input.clientId) }).lean()) as
    | (LeanLink & { status?: ConnectionStatus })
    | null;
  if (existing?.blockedByVendor) return { ok: false, status: 403, message: "This shop isn't taking requests from you.", code: "blocked" };
  if (existing?.blockedByClient) {
    return { ok: false, status: 409, message: "You have blocked this shop. Unblock it first to connect.", code: "blocked" };
  }
  const current = connectionOf(existing);
  if (current === "connected") return { ok: true, connection: "connected", message: `You're already connected with ${vendor.shopName}`, already: true };
  if (current === "requested") return { ok: true, connection: "requested", message: "Request already sent. Waiting for the shop.", already: true };
  if (current === "declined" && existing?.respondedAt && now.getTime() - new Date(existing.respondedAt).getTime() < REQUEST_AGAIN_AFTER_MS) {
    return { ok: false, status: 429, message: "This shop declined your request today. You can ask again tomorrow.", code: "declined_recently" };
  }

  // Only moves from none / declined, so two admins tapping at once send one request
  const set = {
    status: "requested" as const,
    requestedAt: now,
    requestedByUserId: input.byUserId,
    requestedByName: input.byName,
    ...(note ? { requestNote: note } : {}),
  };
  const updated = existing
    ? await VendorLink.findOneAndUpdate(
        { _id: existing._id, status: { $in: ["none", "declined"] } },
        { $set: set, ...(note ? {} : { $unset: { requestNote: "" } }) },
        { new: true, lean: true }
      )
    : await VendorLink.findOneAndUpdate(
        { vendorId: oid(input.vendorId), clientId: oid(input.clientId) },
        { $setOnInsert: { source: "request", ...set } },
        { upsert: true, new: true, lean: true }
      );
  const after = connectionOf(updated as { status?: ConnectionStatus } | null);
  if (!updated || after !== "requested") {
    const now2 = await connectionBetween(input.vendorId, input.clientId);
    return { ok: true, connection: now2, message: now2 === "connected" ? "Already connected" : "Request already sent", already: true };
  }

  const client = (await Client.findById(input.clientId).select("name").lean()) as { name?: string } | null;
  const builderName = client?.name?.trim() || "A builder";
  void PushNotificationService.sendToUsers(
    [input.vendorId],
    "New customer request",
    `${builderName} wants to order material from ${vendor.shopName}. Accept to start taking their orders.`,
    { category: "vendor_customer", side: "vendor", action: "link_request", linkId: String((updated as { _id: unknown })._id) },
    { priority: "high" }
  ).catch((e) => logger.error("Connect request push failed", { vendorId: input.vendorId, error: String(e) }));

  logger.info("Connection requested", { clientId: input.clientId, vendorId: input.vendorId, by: input.byUserId });
  return { ok: true, connection: "requested", message: `Request sent to ${vendor.shopName}`, already: false };
}

/** The builder takes back a request the shop hasn't answered yet. */
export async function cancelConnectionRequest(clientId: string, vendorId: string): Promise<boolean> {
  const result = await VendorLink.updateOne(
    { vendorId: oid(vendorId), clientId: oid(clientId), ...OPEN_REQUEST },
    { $set: { status: "none" }, $unset: { requestedAt: "", requestedByUserId: "", requestedByName: "", requestNote: "" } }
  );
  return result.modifiedCount > 0;
}

/** Builders waiting for this shop to accept, newest first */
export async function listCustomerRequests(vendorId: string) {
  const links = (await VendorLink.find({ vendorId: oid(vendorId), blockedByVendor: { $ne: true }, ...OPEN_REQUEST })
    .sort({ requestedAt: -1, createdAt: -1 })
    .limit(200)
    .lean()) as unknown as LeanLink[];
  const clients = (await Client.find({ _id: { $in: links.map((l) => l.clientId) } })
    .select("name phoneNumber city")
    .lean()) as unknown as { _id: unknown; name?: string; phoneNumber?: string; city?: string }[];
  const byId = new Map(clients.map((c) => [String(c._id), c]));
  return links.map((l) => {
    const c = byId.get(String(l.clientId));
    return {
      linkId: String(l._id),
      clientId: String(l.clientId),
      name: c?.name ?? "Builder",
      phone: c?.phoneNumber ?? null,
      city: c?.city ?? null,
      requestedByName: l.requestedByName ?? null,
      note: l.requestNote ?? null,
      requestedAt: l.requestedAt ?? l.createdAt ?? null,
    };
  });
}

export type RespondResult =
  | { ok: true; connection: "connected" | "declined"; name: string }
  | { ok: false; status: number; message: string };

/**
 * The shop accepts or declines a builder's request. Accepting lets the builder
 * order at once; the builder's admins (and whoever asked) get a push either way.
 */
export async function respondToRequest(input: { vendorId: string; linkId: string; accept: boolean; now?: Date }): Promise<RespondResult> {
  const next = input.accept ? ("connected" as const) : ("declined" as const);
  const link = (await VendorLink.findOneAndUpdate(
    { _id: input.linkId, vendorId: oid(input.vendorId), ...OPEN_REQUEST },
    { $set: { status: next, respondedAt: input.now ?? new Date() } },
    { new: true, lean: true }
  )) as LeanLink | null;
  if (!link) {
    const exists = await VendorLink.exists({ _id: input.linkId, vendorId: oid(input.vendorId) });
    return exists
      ? { ok: false, status: 409, message: "This request was already answered or taken back." }
      : { ok: false, status: 404, message: "Request not found" };
  }

  const [client, vendor] = await Promise.all([
    Client.findById(link.clientId).select("name").lean() as Promise<{ name?: string } | null>,
    Vendor.findById(input.vendorId).select("shopName").lean() as Promise<{ shopName?: string } | null>,
  ]);
  const shopName = vendor?.shopName ?? "The shop";
  const title = input.accept ? "Shop accepted your request" : "Shop declined your request";
  const body = input.accept
    ? `${shopName} accepted. You can now order material from them.`
    : `${shopName} isn't taking your orders right now.`;
  const data = { category: "vendor_link", side: "builder", vendorId: input.vendorId, action: next };
  const clientId = String(link.clientId);
  void (async () => {
    try {
      await PushNotificationService.sendToClientAdmins(clientId, title, body, data, { excludeUserId: link.requestedByUserId });
      if (link.requestedByUserId) await PushNotificationService.sendToUsers([link.requestedByUserId], title, body, data);
    } catch (e) {
      logger.error("Connect answer push failed", { linkId: input.linkId, error: String(e) });
    }
  })();

  logger.info("Connection request answered", { vendorId: input.vendorId, clientId, accepted: input.accept });
  return { ok: true, connection: next, name: client?.name ?? "Builder" };
}

// ─── Invites ────────────────────────────────────────────────────────────────

export type InviteResult =
  | { ok: false; status: number; field?: "name" | "phone" | "email"; message: string }
  | {
      ok: true;
      /**
       * "linked": the shop is already live on Xsite and was asked to connect
       * (it's a favourite now; orders open once it accepts). "connected": it
       * already was connected.
       */
      kind: "invited" | "already_invited" | "linked" | "connected";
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
  invitedByName?: string;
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
    // Already on Xsite: save it as a favourite and ask it to connect. The shop
    // gets a push to accept (step 23); orders open once it does.
    const linked = await setClientPreferences({ clientId: input.clientId, vendorId: String(existing._id), isFavourite: true });
    if (!linked.ok) return linked;
    const asked = await requestConnection({
      clientId: input.clientId,
      vendorId: String(existing._id),
      byUserId: input.invitedBy,
      byName: input.invitedByName || builderName,
    });
    if (!asked.ok) return asked;
    const kind = asked.connection === "connected" ? "connected" : "linked";
    return { ok: true, kind, inviteId: null, shopName: existing.shopName, emailSent: false, shareText };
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
 * as a connected favourite, and their invites are marked joined. Never throws:
 * going live must not fail because of this.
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
      // The shop joined from this builder's invite, so the pair is connected
      // and the builder can order at once
      await VendorLink.updateOne(
        { vendorId: vendor._id, clientId: invite.clientId },
        { $setOnInsert: { source: "invite", isFavourite: true, status: "connected", respondedAt: new Date() } },
        { upsert: true }
      );
      await VendorLink.updateOne(
        { vendorId: vendor._id, clientId: invite.clientId, status: { $ne: "connected" } },
        { $set: { status: "connected", respondedAt: new Date() } }
      );
      // A builder who blocked the shop meanwhile keeps it blocked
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
    // Connected builders, those who ordered or invited the shop before requests
    // existed, and any the shop blocked. Never links a builder made by itself
    // (favourite, block), so the shop can't tell it was blocked.
    $or: [{ status: "connected" }, { firstOrderAt: { $exists: true } }, { source: "invite" }, { blockedByVendor: true }],
  })
    .sort({ lastOrderAt: -1, updatedAt: -1 })
    .limit(500)
    .lean()) as unknown as LeanLink[];

  const clients = (await Client.find({ _id: { $in: links.map((l) => l.clientId) } })
    .select("name phoneNumber city")
    .lean()) as unknown as { _id: unknown; name?: string; phoneNumber?: string; city?: string }[];
  const byId = new Map(clients.map((c) => [String(c._id), c]));
  const balances = await customerBalances(vendorId);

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
        connectedAt: l.respondedAt ?? l.firstOrderAt ?? null,
        orderCount: l.orderCount ?? 0,
        totalValue: l.totalValue ?? 0,
        firstOrderAt: l.firstOrderAt ?? null,
        lastOrderAt: l.lastOrderAt ?? null,
        creditLimit: l.creditLimit ?? 0,
        creditDays: l.creditDays ?? 0,
        // paise the builder still owes for what arrived
        outstanding: balances.get(String(l.clientId))?.due ?? 0,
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
