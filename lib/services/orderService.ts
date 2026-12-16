import { Types, type Document, type Model } from "mongoose";
import { COMPANY_MANAGER_TYPES } from "@/lib/auth/companyOwner";
import type { UserSession } from "@/lib/auth/session";
import * as clientModels from "@/lib/models/super-admin/Client";
import * as staffModels from "@/lib/models/users/Staff";
import * as projectModels from "@/lib/models/Project";
import {
  MAX_ORDER_ITEMS,
  MaterialOrder,
  canMoveOrder,
  type IMaterialOrder,
  type OrderActor,
  type OrderStatus,
} from "@/lib/models/Xsite/MaterialOrder";
import { Vendor } from "@/lib/models/Xsite/Vendor";
import { VendorProduct } from "@/lib/models/Xsite/VendorProduct";
import { loadProjectSite, nearbyVendors, type ProjectSite } from "@/lib/services/marketplace";
import { notifyOrderEvent } from "@/lib/services/orderNotifications";
import { nextOrderNo } from "@/lib/services/orderNumbers";
import { belowMinimumBy, computeOrderTotals } from "@/lib/services/orderTotals";
import { blockBetween, connectionBetween, linkForOrder, notConnectedMessage } from "@/lib/services/vendorLinks";
import { MAX_QTY } from "@/lib/services/vendorProductInput";
import { orderMoney } from "@/lib/services/vendorPayments";
import { applyOrderStock, roundQty } from "@/lib/services/vendorStock";
import { logger } from "@/lib/utils/logger";

// Material orders between a builder's project and a vendor (Xsite-Vendor-Plan.md
// steps 17, 18, 20 and 24). Receiving (step 19) is in orderReceive.ts.
//
// Every status change is one conditional update ("only if the order is still
// <from>"), so two taps, two people or two devices can't move an order twice.
// Stock follows the status: placing reserves it, rejecting or cancelling releases
// it, dispatching takes it out of the shop. Money is whole paise.

// Models declared without types; these are the fields read here
const { Client } = clientModels as unknown as { Client: Model<{ name?: string; phoneNumber?: string }> };
const { Staff } = staffModels as unknown as {
  Staff: Model<{ firstName?: string; lastName?: string; permissions?: string[] }>;
};
const { Projects } = projectModels as unknown as {
  Projects: Model<{ name?: string; address?: string; city?: string; state?: string; siteEngineer?: { name?: string; phoneNumber?: string } }>;
};

/** Staff permission that lets a staff member place orders directly (step 24) */
export const PLACE_ORDERS_PERMISSION = "placeOrders";

type LeanOrder = Omit<IMaterialOrder, keyof Document> & { _id: Types.ObjectId };

export type ServiceError = {
  ok: false;
  status: number;
  message: string;
  code?: string;
  field?: string;
  /** extra details for the app, e.g. the item that ran short */
  details?: Record<string, unknown>;
};
const fail = (status: number, message: string, extra: Partial<ServiceError> = {}): ServiceError => ({
  ok: false,
  status,
  message,
  ...extra,
});

const isId = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{24}$/i.test(v);
const rupees = (paise: number) => `₹${(paise / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
const cleanStr = (v: unknown, max: number) => (typeof v === "string" ? v.trim().replace(/\s+/g, " ").slice(0, max) : "");

// ─── Who is acting ──────────────────────────────────────────────────────────

export const isCompanyManager = (session: UserSession) => COMPANY_MANAGER_TYPES.includes(session.userType);

/** Whether this builder-side account may place orders without approval (step 24) */
export async function canPlaceOrders(session: UserSession): Promise<boolean> {
  if (isCompanyManager(session)) return true;
  if (session.userType !== "staff" || !session.userId) return false;
  const staff = (await Staff.findById(session.userId).select("permissions").lean()) as { permissions?: string[] } | null;
  return !!staff?.permissions?.includes(PLACE_ORDERS_PERMISSION);
}

export async function accountName(session: UserSession): Promise<string> {
  if (session.userType === "staff" && session.userId) {
    const s = (await Staff.findById(session.userId).select("firstName lastName").lean()) as { firstName?: string; lastName?: string } | null;
    const name = [s?.firstName, s?.lastName].filter(Boolean).join(" ").trim();
    if (name) return name;
  }
  return session.email.split("@")[0] || "Builder";
}

// ─── Placing an order (step 17) ─────────────────────────────────────────────

export interface PlaceOrderInput {
  projectId?: unknown;
  sectionId?: unknown;
  miniSectionId?: unknown;
  vendorId?: unknown;
  items?: unknown;
  requiredBy?: unknown;
  note?: unknown;
  deliveryAddress?: unknown;
}

type ParsedLine = { productId: string; qty: number };

function parseItems(items: unknown): ParsedLine[] | ServiceError {
  if (!Array.isArray(items) || items.length === 0) return fail(400, "Add at least one item", { field: "items" });
  if (items.length > MAX_ORDER_ITEMS) return fail(400, `An order can have at most ${MAX_ORDER_ITEMS} items`, { field: "items" });
  const byId = new Map<string, number>();
  for (const raw of items) {
    const item = (raw ?? {}) as { productId?: unknown; qty?: unknown };
    if (!isId(item.productId)) return fail(400, "Each item needs a productId", { field: "items" });
    const qty = typeof item.qty === "number" ? item.qty : Number(item.qty);
    if (!Number.isFinite(qty) || qty <= 0 || qty > MAX_QTY) return fail(400, "Each quantity must be more than 0", { field: "items" });
    byId.set(item.productId, roundQty((byId.get(item.productId) ?? 0) + qty));
  }
  return [...byId].map(([productId, qty]) => ({ productId, qty }));
}

function parseRequiredBy(v: unknown): Date | undefined | ServiceError {
  if (v === undefined || v === null || v === "") return undefined;
  const d = new Date(String(v));
  if (Number.isNaN(d.getTime())) return fail(400, "requiredBy must be a date", { field: "requiredBy" });
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  if (d < startOfToday) return fail(400, "The required-by date can't be in the past", { field: "requiredBy" });
  if (d.getTime() - Date.now() > 366 * 86_400_000) return fail(400, "The required-by date must be within a year", { field: "requiredBy" });
  return d;
}

/** Why a vendor isn't in this site's list, for a clear message */
async function whyNotOrderable(site: ProjectSite, vendorId: string): Promise<ServiceError> {
  const block = await blockBetween(vendorId, site.clientId);
  if (block === "client") return fail(403, "You have blocked this shop. Unblock it in My Suppliers to order.", { code: "blocked" });
  if (block === "vendor") return fail(403, "This shop isn't taking orders from you.", { code: "blocked" });
  const vendor = (await Vendor.findById(vendorId).select("status").lean()) as { status?: string } | null;
  if (!vendor) return fail(404, "Shop not found");
  if (vendor.status !== "active") return fail(409, "This shop isn't taking orders on Xsite right now.", { code: "vendor_unavailable" });
  // Connected shops are always in the site's list, so a shop missing from it
  // isn't connected: say that first, it's what the builder can fix
  const notConnected = await connectionError(vendorId, site.clientId);
  if (notConnected) return notConnected;
  return fail(409, "This shop doesn't deliver to this site.", { code: "out_of_range" });
}

/** Orders go only to shops that accepted the builder's request (code "not_connected") */
async function connectionError(vendorId: string, clientId: string): Promise<ServiceError | null> {
  const connection = await connectionBetween(vendorId, clientId);
  if (connection === "connected") return null;
  return fail(connection === "requested" ? 409 : 403, notConnectedMessage(connection), { code: "not_connected" });
}

export type PlaceOrderResult = { ok: true; order: LeanOrder; requested: boolean } | ServiceError;

/**
 * Checks everything, then places the order (stock reserved) or, for staff
 * without the placeOrders permission, saves it as a request for an admin.
 * Prices always come from the vendor's products, never from the app.
 */
export async function placeOrder(session: UserSession, input: PlaceOrderInput): Promise<PlaceOrderResult> {
  if (!isId(input.projectId)) return fail(400, "A valid projectId is required", { field: "projectId" });
  if (!isId(input.vendorId)) return fail(400, "Choose a shop", { field: "vendorId" });
  const vendorId = input.vendorId;

  const lines = parseItems(input.items);
  if (!Array.isArray(lines)) return lines;
  const requiredBy = parseRequiredBy(input.requiredBy);
  if (requiredBy && "ok" in requiredBy) return requiredBy;
  const note = cleanStr(input.note, 1000);
  const sectionId = isId(input.sectionId) ? input.sectionId : undefined;
  const miniSectionId = isId(input.miniSectionId) ? input.miniSectionId : undefined;

  const site = await loadProjectSite(input.projectId);
  if (!site) return fail(404, "Project not found");

  // The shop must be live, unblocked, and deliver to this site (same rule as search)
  const nearby = await nearbyVendors(site);
  if (!nearby.ok) return fail(409, "Pin the site location once so we can check the shop delivers there.", { code: "needs_location" });
  const vendor = nearby.vendors.find((v) => v.vendorId === vendorId);
  if (!vendor) return whyNotOrderable(site, vendorId);
  const notConnected = await connectionError(vendorId, site.clientId);
  if (notConnected) return notConnected;

  // Products: this vendor's, live, priced
  const products = (await VendorProduct.find({ _id: { $in: lines.map((l) => l.productId) }, vendorId, isActive: true })
    .select("masterSku name brand size hsn unit specs price")
    .lean()) as unknown as {
    _id: unknown;
    masterSku?: string;
    name: string;
    brand?: string;
    size?: string;
    hsn?: string;
    unit: string;
    specs?: Record<string, string>;
    price: { amount: number | null; gstRate: number; inclGst: boolean };
  }[];
  const byId = new Map(products.map((p) => [String(p._id), p]));
  for (const line of lines) {
    const p = byId.get(line.productId);
    if (!p) return fail(409, "An item in your cart is no longer sold by this shop. Remove it and try again.", { code: "product_gone", details: { productId: line.productId } });
    if (typeof p.price?.amount !== "number") return fail(409, `${p.name} has no price yet. Ask the shop or remove it.`, { code: "unpriced", details: { productId: line.productId } });
  }

  const priced = lines.map((l) => {
    const p = byId.get(l.productId)!;
    return { line: l, product: p, priced: { qty: l.qty, price: { amount: p.price.amount as number, gstRate: p.price.gstRate, inclGst: !!p.price.inclGst } } };
  });
  const { lines: money, totals } = computeOrderTotals(priced.map((p) => p.priced), vendor.deliveryCharge);
  const short = belowMinimumBy(totals, vendor.minOrderValue);
  if (short > 0) {
    return fail(409, `${vendor.shopName} takes orders of ${rupees(vendor.minOrderValue)} or more. Add ${rupees(short)} more.`, {
      code: "below_minimum",
      details: { minOrderValue: vendor.minOrderValue, shortBy: short },
    });
  }

  const direct = await canPlaceOrders(session);
  const now = new Date();
  const orderId = new Types.ObjectId();
  const project = (await Projects.findById(input.projectId).select("name address city state siteEngineer").lean()) as {
    name?: string;
    address?: string;
    city?: string;
    state?: string;
    siteEngineer?: { name?: string; phoneNumber?: string };
  } | null;

  const override = (input.deliveryAddress ?? {}) as { line?: unknown; contactName?: unknown; contactPhone?: unknown };
  const contactPhone = cleanStr(override.contactPhone, 20).replace(/\D/g, "").slice(-10) || (project?.siteEngineer?.phoneNumber ?? "").replace(/\D/g, "").slice(-10);
  const deliveryAddress = {
    line: cleanStr(override.line, 300) || project?.address || site.name,
    city: site.city || project?.city || "—",
    state: project?.state || "—",
    ...(site.point ? { location: { type: "Point" as const, coordinates: site.point } } : {}),
    contactName: cleanStr(override.contactName, 120) || project?.siteEngineer?.name || undefined,
    ...(contactPhone.length === 10 ? { contactPhone } : {}),
  };

  const status: OrderStatus = direct ? "placed" : "requested";
  const placedByName = await accountName(session);

  if (direct) {
    const reserved = await applyOrderStock({
      kind: "reserve",
      vendorId,
      orderId: String(orderId),
      lines,
      byUserId: session.loginUserId,
      note: "Held for an order",
    });
    if (!reserved.ok) return stockFailure(reserved);
  }

  let order: LeanOrder;
  try {
    const orderNo = await nextOrderNo(vendorId);
    const created = await MaterialOrder.create({
      _id: orderId,
      orderNo,
      clientId: site.clientId,
      projectId: site.projectId,
      sectionId,
      miniSectionId,
      vendorId,
      items: priced.map((p, i) => ({
        productId: p.line.productId,
        masterSku: p.product.masterSku,
        name: p.product.name,
        brand: p.product.brand,
        size: p.product.size,
        hsn: p.product.hsn,
        unit: p.product.unit,
        specs: p.product.specs ?? {},
        qty: p.line.qty,
        priceAtOrder: money[i].priceAtOrder,
        gstRate: money[i].gstRate,
      })),
      status,
      deliveryAddress,
      requiredBy,
      note: note || undefined,
      totals,
      timeline: [{ status, at: now, byUserId: session.loginUserId, byType: "builder", note: direct ? undefined : "Sent for approval" }],
      placedBy: session.loginUserId,
      placedByAccountId: session.userId ?? undefined,
      placedByName,
    });
    order = created.toObject() as unknown as LeanOrder;
  } catch (error) {
    if (direct) {
      await applyOrderStock({ kind: "release", vendorId, orderId: String(orderId), lines, note: "Order could not be saved" }).catch(() => undefined);
    }
    throw error;
  }

  if (direct) await linkForOrder(vendorId, site.clientId, now).catch((e) => logger.error("linkForOrder failed", { orderId: String(orderId), error: String(e) }));
  logger.info(direct ? "Order placed" : "Order requested", { orderId: String(orderId), orderNo: order.orderNo, vendorId, clientId: site.clientId });
  notifyOrderEvent(order, direct ? "placed" : "requested");
  return { ok: true, order, requested: !direct };
}

const stockFailure = (r: { ok: false; reason: "short" | "not_found"; productId: string; name?: string; unit?: string; available?: number }) =>
  r.reason === "short"
    ? fail(409, r.available ? `Only ${r.available} ${r.unit} left of ${r.name}. Lower the quantity and try again.` : `${r.name} just went out of stock.`, {
        code: "short",
        details: { productId: r.productId, available: r.available ?? 0 },
      })
    : fail(409, "An item is no longer sold by this shop. Remove it and try again.", { code: "product_gone", details: { productId: r.productId } });

// ─── Status changes ─────────────────────────────────────────────────────────

/**
 * Moves the order from one of `from` to `to` in one conditional write, adding a
 * timeline entry. null when the order isn't in `from` any more.
 */
async function moveOrder(
  filter: Record<string, unknown>,
  from: OrderStatus[],
  to: OrderStatus,
  entry: { byUserId?: string; byType: OrderActor; note?: string },
  set: Record<string, unknown> = {}
): Promise<LeanOrder | null> {
  const allowed = from.filter((f) => canMoveOrder(f, to));
  if (allowed.length === 0) return null;
  return (await MaterialOrder.findOneAndUpdate(
    { ...filter, status: { $in: allowed } },
    { $set: { status: to, ...set }, $push: { timeline: { status: to, at: new Date(), ...entry } } },
    { new: true, lean: true }
  )) as LeanOrder | null;
}

const STATUS_WORDS: Record<OrderStatus, string> = {
  requested: "waiting for approval",
  placed: "new",
  accepted: "accepted",
  rejected: "rejected",
  packed: "packed",
  dispatched: "on the way",
  delivered: "delivered",
  partially_received: "partly received",
  received: "received",
  cancelled: "cancelled",
};

async function conflict(filter: Record<string, unknown>, action: string): Promise<ServiceError> {
  const current = (await MaterialOrder.findOne(filter).select("status").lean()) as { status: OrderStatus } | null;
  if (!current) return fail(404, "Order not found");
  return fail(409, `Can't ${action}: this order is ${STATUS_WORDS[current.status]}.`, { code: "wrong_status", details: { status: current.status } });
}

const linesOf = (order: LeanOrder) => order.items.map((i) => ({ productId: String(i.productId), qty: i.qty }));

export type OrderResult = { ok: true; order: LeanOrder; message: string } | ServiceError;

// ─── Vendor actions (step 18, vendor cancel from step 20) ───────────────────

export const VENDOR_ACTIONS = ["accept", "reject", "pack", "dispatch", "deliver", "cancel", "dispatch_rest", "close_shortfall"] as const;
export type VendorAction = (typeof VENDOR_ACTIONS)[number];

export async function vendorOrderAction(input: {
  vendorId: string;
  orderId: string;
  loginUserId: string;
  action: unknown;
  body: Record<string, unknown>;
}): Promise<OrderResult> {
  const action = input.action as VendorAction;
  if (!VENDOR_ACTIONS.includes(action)) return fail(400, `action must be one of ${VENDOR_ACTIONS.join(", ")}`, { field: "action" });
  const filter = { _id: new Types.ObjectId(input.orderId), vendorId: new Types.ObjectId(input.vendorId) };
  const by = { byUserId: input.loginUserId, byType: "vendor" as const };
  const reason = cleanStr(input.body.reason, 500);

  switch (action) {
    case "accept": {
      const order = await moveOrder(filter, ["placed"], "accepted", by);
      if (!order) return conflict(filter, "accept");
      notifyOrderEvent(order, "accepted");
      return { ok: true, order, message: "Order accepted" };
    }

    case "reject":
    case "cancel": {
      if (reason.length < 3) return fail(400, "Tell the builder why", { field: "reason" });
      const order =
        action === "reject"
          ? await moveOrder(filter, ["placed"], "rejected", { ...by, note: reason }, { closedReason: reason })
          : await moveOrder(filter, ["accepted", "packed"], "cancelled", { ...by, note: reason }, { closedReason: reason });
      if (!order) return conflict(filter, action === "reject" ? "reject" : "cancel");
      await releaseStock(order, input.loginUserId, action === "reject" ? "Order rejected" : "Cancelled by shop");
      notifyOrderEvent(order, action === "reject" ? "rejected" : "cancelled_by_vendor");
      return { ok: true, order, message: action === "reject" ? "Order rejected" : "Order cancelled" };
    }

    case "pack": {
      const order = await moveOrder(filter, ["accepted"], "packed", by);
      if (!order) return conflict(filter, "mark as packed");
      return { ok: true, order, message: "Marked as packed" };
    }

    case "dispatch": {
      const driverPhone = String(input.body.driverPhone ?? "").replace(/\D/g, "").slice(-10);
      if (driverPhone.length !== 10) return fail(400, "Enter the driver's 10-digit mobile number", { field: "driverPhone" });
      const dispatchInfo = {
        vehicleNo: cleanStr(input.body.vehicleNo, 20).toUpperCase() || undefined,
        driverName: cleanStr(input.body.driverName, 120) || undefined,
        driverPhone,
      };
      const order = await moveOrder(filter, ["accepted", "packed"], "dispatched", by, { dispatchInfo });
      if (!order) return conflict(filter, "dispatch");
      const moved = await applyOrderStock({
        kind: "dispatch",
        vendorId: input.vendorId,
        orderId: input.orderId,
        lines: linesOf(order),
        byUserId: input.loginUserId,
        note: `Dispatched ${order.orderNo}`,
      });
      if (!moved.ok) {
        // Put the status back; the stock numbers no longer match the order
        await MaterialOrder.updateOne(
          { _id: order._id, status: "dispatched" },
          { $set: { status: order.timeline[order.timeline.length - 2]?.status ?? "accepted" }, $pop: { timeline: 1 }, $unset: { dispatchInfo: 1 } }
        );
        logger.error("Dispatch stock change refused", { orderId: input.orderId, result: moved });
        return fail(409, "The stock held for this order doesn't match. Check the product's stock history, then try again.", { code: "stock_mismatch" });
      }
      notifyOrderEvent(order, "dispatched");
      return { ok: true, order, message: "Marked as dispatched" };
    }

    case "deliver": {
      const images = parseImages(input.body.images);
      if (!Array.isArray(images)) return images;
      const deliveryProof = {
        images,
        receivedBy: cleanStr(input.body.receivedBy, 120) || undefined,
        receivedAt: new Date(),
      };
      const order = await moveOrder(filter, ["dispatched"], "delivered", by, { deliveryProof });
      if (!order) return conflict(filter, "mark as delivered");
      notifyOrderEvent(order, "delivered");
      return { ok: true, order, message: "Marked as delivered. The builder will confirm what they received." };
    }

    case "dispatch_rest": {
      // Short delivery: the vendor sends what was missing. Stock already left at the first dispatch.
      const order = await moveOrder(filter, ["partially_received"], "dispatched", { ...by, note: "Sending the rest" });
      if (!order) return conflict(filter, "send the rest");
      notifyOrderEvent(order, "dispatched");
      return { ok: true, order, message: "Marked as dispatched" };
    }

    case "close_shortfall": {
      if (reason.length < 3) return fail(400, "Say why the rest won't be sent", { field: "reason" });
      const restock = input.body.restock === true;
      const order = await moveOrder(filter, ["partially_received"], "received", { ...by, note: reason }, { closedReason: reason });
      if (!order) return conflict(filter, "close the order");
      if (restock) {
        const back = order.items
          .map((i) => ({ productId: String(i.productId), qty: roundQty(i.qty - (i.qtyDelivered ?? 0)) }))
          .filter((l) => l.qty > 0);
        const res = await applyOrderStock({ kind: "return", vendorId: input.vendorId, orderId: input.orderId, lines: back, byUserId: input.loginUserId, note: "Not delivered, back in stock" });
        if (!res.ok) logger.error("Restocking a short delivery failed", { orderId: input.orderId, res });
      }
      notifyOrderEvent(order, "shortfall_closed");
      return { ok: true, order, message: "Order closed" };
    }
  }
}

async function releaseStock(order: LeanOrder, byUserId: string | undefined, note: string) {
  const res = await applyOrderStock({
    kind: "release",
    vendorId: String(order.vendorId),
    orderId: String(order._id),
    lines: linesOf(order),
    byUserId,
    note,
  });
  if (!res.ok) logger.error("Releasing stock for an order failed", { orderId: String(order._id), res });
}

/** Delivery or receipt photos already uploaded: [{ url, publicId? }], https only, at most 5 */
export function parseImages(raw: unknown): { url: string; publicId?: string }[] | ServiceError {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > 5) return fail(400, "Send at most 5 photos", { field: "images" });
  const out: { url: string; publicId?: string }[] = [];
  for (const r of raw) {
    const img = (r ?? {}) as { url?: unknown; publicId?: unknown };
    if (typeof img.url !== "string" || !/^https:\/\/\S{8,600}$/.test(img.url)) return fail(400, "Each photo needs an https url", { field: "images" });
    out.push({ url: img.url, ...(typeof img.publicId === "string" ? { publicId: img.publicId.slice(0, 200) } : {}) });
  }
  return out;
}

// ─── Builder actions: cancel (step 20), approve a request (step 24) ─────────

/** Builder-side access to one order: the company's managers, or staff on that project */
export async function loadBuilderOrder(session: UserSession, orderId: string): Promise<LeanOrder | ServiceError> {
  if (!isId(orderId)) return fail(404, "Order not found");
  const order = (await MaterialOrder.findById(orderId).lean()) as LeanOrder | null;
  if (!order || !session.clientIds.includes(String(order.clientId))) return fail(404, "Order not found");
  return order;
}

export async function cancelByBuilder(session: UserSession, order: LeanOrder, rawReason: unknown): Promise<OrderResult> {
  const reason = cleanStr(rawReason, 500);
  if (reason.length < 3) return fail(400, "Tell the shop why you're cancelling", { field: "reason" });
  // Staff may cancel only what they placed or requested
  if (!isCompanyManager(session) && String(order.placedBy) !== session.loginUserId) {
    return fail(403, "Only an admin or whoever placed this order can cancel it");
  }
  const filter = { _id: order._id };
  const updated = await moveOrder(filter, ["requested", "placed", "accepted", "packed"], "cancelled", { byUserId: session.loginUserId, byType: "builder", note: reason }, { closedReason: reason });
  if (!updated) return conflict(filter, "cancel");
  // A request held no stock
  if (order.status !== "requested") {
    await releaseStock(updated, session.loginUserId, "Cancelled by builder");
    notifyOrderEvent(updated, "cancelled_by_builder");
  }
  return { ok: true, order: updated, message: "Order cancelled" };
}

/** An admin approves a staff request into a real order (stock reserved), or declines it */
export async function decideRequest(session: UserSession, order: LeanOrder, approve: boolean, rawReason?: unknown): Promise<OrderResult> {
  if (!isCompanyManager(session)) return fail(403, "Only the company owner or an admin can approve orders");
  const filter = { _id: order._id };
  if (order.status !== "requested") return conflict(filter, approve ? "approve" : "decline");

  if (!approve) {
    const reason = cleanStr(rawReason, 500) || "Not approved";
    const declined = await moveOrder(filter, ["requested"], "cancelled", { byUserId: session.loginUserId, byType: "builder", note: reason }, { closedReason: reason });
    if (!declined) return conflict(filter, "decline");
    notifyOrderEvent(declined, "request_declined");
    return { ok: true, order: declined, message: "Request declined" };
  }

  // The shop must still be orderable from this site
  const site = await loadProjectSite(String(order.projectId));
  if (!site) return fail(404, "Project not found");
  const nearby = await nearbyVendors(site);
  if (!nearby.ok || !nearby.vendors.some((v) => v.vendorId === String(order.vendorId))) return whyNotOrderable(site, String(order.vendorId));
  const notConnected = await connectionError(String(order.vendorId), String(order.clientId));
  if (notConnected) return notConnected;

  const reserved = await applyOrderStock({
    kind: "reserve",
    vendorId: String(order.vendorId),
    orderId: String(order._id),
    lines: linesOf(order),
    byUserId: session.loginUserId,
    note: "Held for an order",
  });
  if (!reserved.ok) return stockFailure(reserved);

  const placed = await moveOrder(filter, ["requested"], "placed", { byUserId: session.loginUserId, byType: "builder", note: "Approved" });
  if (!placed) {
    await applyOrderStock({ kind: "release", vendorId: String(order.vendorId), orderId: String(order._id), lines: linesOf(order), note: "Approval clashed" });
    return conflict(filter, "approve");
  }
  await linkForOrder(String(order.vendorId), String(order.clientId), new Date()).catch(() => undefined);
  notifyOrderEvent(placed, "placed");
  notifyOrderEvent(placed, "request_approved");
  return { ok: true, order: placed, message: "Approved and sent to the shop" };
}

// ─── Lists and views ────────────────────────────────────────────────────────

export const BUILDER_STATUS_GROUPS: Record<string, OrderStatus[]> = {
  approval: ["requested"],
  open: ["placed", "accepted", "packed"],
  on_the_way: ["dispatched", "delivered", "partially_received"],
  done: ["received", "rejected", "cancelled"],
};

export const VENDOR_STATUS_GROUPS: Record<string, OrderStatus[]> = {
  new: ["placed"],
  active: ["accepted", "packed", "dispatched", "delivered", "partially_received"],
  done: ["received", "rejected", "cancelled"],
};

/** status may be a single status or a group name; null = no filter */
export const statusFilter = (raw: string | null, groups: Record<string, OrderStatus[]>, allowed: readonly OrderStatus[]): OrderStatus[] | null | ServiceError => {
  if (!raw) return null;
  if (groups[raw]) return groups[raw];
  if ((allowed as readonly string[]).includes(raw)) return [raw as OrderStatus];
  return fail(400, `Unknown status ${raw}`, { field: "status" });
};

const ORDER_LIST_FIELDS =
  "orderNo clientId projectId vendorId status items.name items.qty items.unit items.qtyDelivered items.priceAtOrder items.gstRate totals requiredBy createdAt updatedAt placedByName payment.status payment.amountPaid reviewedAt";

export async function listOrders(filter: Record<string, unknown>, page: number, limit: number) {
  const [orders, total] = await Promise.all([
    MaterialOrder.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).select(ORDER_LIST_FIELDS).lean(),
    MaterialOrder.countDocuments(filter),
  ]);
  return { orders: orders as unknown as LeanOrder[], total, page, limit, hasMore: page * limit < total };
}

/** Names for a list of orders: shops for the builder, builders and projects for the vendor */
export async function namesFor(orders: LeanOrder[]) {
  const ids = (k: "vendorId" | "clientId" | "projectId") => [...new Set(orders.map((o) => String(o[k])))];
  const [vendors, clients, projects] = await Promise.all([
    Vendor.find({ _id: { $in: ids("vendorId") } }).select("shopName phone upiId address.city").lean(),
    Client.find({ _id: { $in: ids("clientId") } }).select("name phoneNumber").lean(),
    Projects.find({ _id: { $in: ids("projectId") } }).select("name").lean(),
  ]);
  const map = <T extends { _id: unknown }>(rows: T[]) => new Map(rows.map((r) => [String(r._id), r]));
  return {
    vendors: map(vendors as unknown as { _id: unknown; shopName: string; phone?: string; upiId?: string; address?: { city?: string } }[]),
    clients: map(clients as unknown as { _id: unknown; name?: string; phoneNumber?: string }[]),
    projects: map(projects as unknown as { _id: unknown; name?: string }[]),
  };
}

const baseJson = (o: LeanOrder) => ({
  _id: String(o._id),
  orderNo: o.orderNo,
  status: o.status,
  projectId: String(o.projectId),
  vendorId: String(o.vendorId),
  items: (o.items ?? []).map((i) => ({
    productId: i.productId ? String(i.productId) : undefined,
    masterSku: i.masterSku ?? null,
    name: i.name,
    brand: i.brand ?? null,
    size: i.size ?? null,
    unit: i.unit,
    specs: i.specs instanceof Map ? Object.fromEntries(i.specs) : (i.specs ?? {}),
    qty: i.qty,
    qtyDelivered: i.qtyDelivered ?? 0,
    priceAtOrder: i.priceAtOrder,
    gstRate: i.gstRate,
  })),
  totals: o.totals,
  requiredBy: o.requiredBy ?? null,
  note: o.note ?? null,
  deliveryAddress: o.deliveryAddress
    ? {
        line: o.deliveryAddress.line,
        city: o.deliveryAddress.city,
        state: o.deliveryAddress.state,
        pincode: o.deliveryAddress.pincode ?? null,
        contactName: o.deliveryAddress.contactName ?? null,
        contactPhone: o.deliveryAddress.contactPhone ?? null,
        // [longitude, latitude]
        location: o.deliveryAddress.location?.coordinates ?? null,
      }
    : null,
  dispatchInfo: o.dispatchInfo ?? null,
  deliveryProof: o.deliveryProof ?? null,
  closedReason: o.closedReason ?? null,
  timeline: (o.timeline ?? []).map((t) => ({ status: t.status, at: t.at, byType: t.byType, note: t.note ?? null })),
  payment: { status: o.payment?.status ?? "unpaid", amountPaid: o.payment?.amountPaid ?? 0 },
  /** paise: what is owed for what arrived (0 until the builder confirms receipt) */
  billed: orderMoney(o).billed,
  due: orderMoney(o).due,
  createdAt: (o as unknown as { createdAt?: Date }).createdAt ?? null,
  updatedAt: (o as unknown as { updatedAt?: Date }).updatedAt ?? null,
});

type Names = Awaited<ReturnType<typeof namesFor>>;

/** What the builder sees: the shop's contact and UPI to pay */
export const builderOrderJson = (o: LeanOrder, names: Names) => {
  const v = names.vendors.get(String(o.vendorId));
  return {
    ...baseJson(o),
    projectName: names.projects.get(String(o.projectId))?.name ?? null,
    sectionId: o.sectionId ?? null,
    miniSectionId: o.miniSectionId ?? null,
    vendor: v ? { shopName: v.shopName, phone: v.phone ?? null, city: v.address?.city ?? null, upiId: v.upiId ?? null } : null,
    placedByName: o.placedByName ?? null,
    canReview: o.status === "received" && !o.reviewedAt,
    reviewedAt: o.reviewedAt ?? null,
  };
};

/** What the vendor sees: the builder, project name and site; nothing internal to the builder */
export const vendorOrderJson = (o: LeanOrder, names: Names) => {
  const c = names.clients.get(String(o.clientId));
  return {
    ...baseJson(o),
    projectName: names.projects.get(String(o.projectId))?.name ?? null,
    builder: { name: c?.name ?? "Builder", phone: c?.phoneNumber ?? null },
    allowedActions: allowedVendorActions(o.status),
  };
};

export function allowedVendorActions(status: OrderStatus): VendorAction[] {
  switch (status) {
    case "placed":
      return ["accept", "reject"];
    case "accepted":
      return ["pack", "dispatch", "cancel"];
    case "packed":
      return ["dispatch", "cancel"];
    case "dispatched":
      return ["deliver"];
    case "partially_received":
      return ["dispatch_rest", "close_shortfall"];
    default:
      return [];
  }
}
