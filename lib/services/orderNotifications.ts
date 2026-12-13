import { PushNotificationService } from "@/lib/services/pushNotificationService";
import { logger } from "@/lib/utils/logger";

// Push notifications for material orders (Xsite-Vendor-Plan.md step 23).
// data.category "material_order" lets the app open the order on the right side:
// data.side "vendor" → vendor order screen, "builder" → builder order screen.
// Never throws and never delays the request: sending runs in the background.
//
// Who hears what:
//   vendor   new order, cancelled by the builder, received (in full or in part)
//   builder  accepted, rejected, dispatched (driver phone), delivered, cancelled by
//            the shop, short delivery closed; admins also hear about staff requests,
//            and the staff member hears whether their request was approved.

export type OrderEvent =
  | "requested"
  | "request_approved"
  | "request_declined"
  | "placed"
  | "accepted"
  | "rejected"
  | "dispatched"
  | "delivered"
  | "cancelled_by_builder"
  | "cancelled_by_vendor"
  | "shortfall_closed"
  | "received"
  | "partially_received";

interface NotifiableOrder {
  _id: unknown;
  orderNo: string;
  vendorId: unknown;
  clientId: unknown;
  projectId?: unknown;
  sectionId?: unknown;
  placedByAccountId?: string;
  placedByName?: string;
  closedReason?: string;
  totals?: { grand: number };
  items?: unknown[];
  dispatchInfo?: { driverName?: string; driverPhone?: string; vehicleNo?: string };
}

const rupees = (paise = 0) => `₹${(paise / 100).toLocaleString("en-IN", { maximumFractionDigits: 0 })}`;

type Message = { to: "vendor" | "builder" | "admins" | "placer"; title: string; body: string };

export function messagesFor(order: NotifiableOrder, event: OrderEvent): Message[] {
  const n = order.orderNo;
  const items = order.items?.length ?? 0;
  const itemsText = `${items} item${items === 1 ? "" : "s"}`;
  switch (event) {
    case "placed":
      return [{ to: "vendor", title: "New order", body: `${n}: ${itemsText}, ${rupees(order.totals?.grand)}. Accept it soon.` }];
    case "cancelled_by_builder":
      return [{ to: "vendor", title: "Order cancelled", body: `The builder cancelled ${n}${order.closedReason ? `: ${order.closedReason}` : "."}` }];
    case "requested":
      return [{ to: "admins", title: "Order needs approval", body: `${order.placedByName ?? "A staff member"} wants to order ${itemsText} (${rupees(order.totals?.grand)}).` }];
    case "request_approved":
      return [{ to: "placer", title: "Order approved", body: `Your order request was approved and sent to the shop (${n}).` }];
    case "request_declined":
      return [{ to: "placer", title: "Order request declined", body: order.closedReason ? `Reason: ${order.closedReason}` : `Your request ${n} wasn't approved.` }];
    case "accepted":
      return [{ to: "builder", title: "Order accepted", body: `The shop accepted ${n}.` }];
    case "rejected":
      return [{ to: "builder", title: "Order rejected", body: `The shop rejected ${n}${order.closedReason ? `: ${order.closedReason}` : "."}` }];
    case "cancelled_by_vendor":
      return [{ to: "builder", title: "Order cancelled by the shop", body: `${n}${order.closedReason ? `: ${order.closedReason}` : ""}` }];
    case "dispatched": {
      const d = order.dispatchInfo;
      const driver = d?.driverPhone ? ` Driver ${d.driverName ? `${d.driverName}, ` : ""}${d.driverPhone}.` : "";
      return [{ to: "builder", title: "Material on the way", body: `${n} has left the shop.${driver}` }];
    }
    case "delivered":
      return [{ to: "builder", title: "Material delivered", body: `${n} was delivered. Please check it and confirm what you received.` }];
    case "received":
      return [{ to: "vendor", title: "Order received", body: `The builder confirmed receiving ${n}.` }];
    case "partially_received":
      return [{ to: "vendor", title: "Short delivery", body: `The builder received only part of ${n}. Send the rest or close the order.` }];
    case "shortfall_closed":
      return [{ to: "builder", title: "Order closed", body: `The shop closed ${n} without sending the rest${order.closedReason ? `: ${order.closedReason}` : "."}` }];
  }
}

export async function sendOrderNotifications(order: NotifiableOrder, event: OrderEvent): Promise<void> {
  const orderId = String(order._id);
  const clientId = String(order.clientId);
  for (const m of messagesFor(order, event)) {
    const side = m.to === "vendor" ? "vendor" : "builder";
    const data = { category: "material_order", orderId, action: event, side, orderNo: order.orderNo };
    try {
      if (m.to === "vendor") {
        // Vendors register their push token with their Vendor _id
        await PushNotificationService.sendToUsers([String(order.vendorId)], m.title, m.body, data, { priority: "high" });
      } else if (m.to === "admins") {
        await PushNotificationService.sendToClientAdmins(clientId, m.title, m.body, data, { priority: "high", excludeUserId: order.placedByAccountId });
      } else if (m.to === "placer") {
        if (order.placedByAccountId) await PushNotificationService.sendToUsers([order.placedByAccountId], m.title, m.body, data);
      } else {
        // The company's admins, plus whoever placed it (often a site engineer)
        await PushNotificationService.sendToClientAdmins(clientId, m.title, m.body, data, { excludeUserId: order.placedByAccountId });
        if (order.placedByAccountId) await PushNotificationService.sendToUsers([order.placedByAccountId], m.title, m.body, data);
      }
    } catch (error) {
      logger.error("Order notification failed", { orderId, event, to: m.to, error: String(error) });
    }
  }
}

/** Fire and forget */
export function notifyOrderEvent(order: NotifiableOrder, event: OrderEvent): void {
  void sendOrderNotifications(order, event).catch((error) =>
    logger.error("Order notification failed", { orderId: String(order._id), event, error: String(error) })
  );
  void logOrderActivity(order, event).catch((error) =>
    logger.error("Order activity log failed", { orderId: String(order._id), event, error: String(error) })
  );
}

// ─── Notification feed (step 23) ────────────────────────────────────────────
// Each order event is also written to the company's activity log, so it shows in
// the app's notification feed with the rest of the project's activity.

/** Who did it, as the feed shows it: the shop for shop events, else the builder's side */
const VENDOR_EVENTS: OrderEvent[] = ["accepted", "rejected", "dispatched", "delivered", "cancelled_by_vendor", "shortfall_closed"];

export function activityDescription(order: NotifiableOrder, event: OrderEvent, shopName: string): string {
  const no = order.orderNo;
  switch (event) {
    case "requested":
      return `Order ${no} to ${shopName} sent for approval`;
    case "request_approved":
      return `Order ${no} approved and sent to ${shopName}`;
    case "request_declined":
      return `Order request ${no} declined`;
    case "placed":
      return `Order ${no} placed with ${shopName} (${rupees(order.totals?.grand)})`;
    case "accepted":
      return `${shopName} accepted order ${no}`;
    case "rejected":
      return `${shopName} rejected order ${no}`;
    case "dispatched":
      return `Order ${no} is on the way from ${shopName}`;
    case "delivered":
      return `${shopName} delivered order ${no}. Check and receive it.`;
    case "cancelled_by_builder":
      return `Order ${no} to ${shopName} cancelled`;
    case "cancelled_by_vendor":
      return `${shopName} cancelled order ${no}`;
    case "shortfall_closed":
      return `${shopName} closed order ${no} with less delivered`;
    case "received":
      return `Order ${no} received into project stock`;
    case "partially_received":
      return `Part of order ${no} received into project stock`;
  }
}

export async function logOrderActivity(order: NotifiableOrder, event: OrderEvent): Promise<void> {
  const [{ Activity }, { Vendor }] = await Promise.all([import("@/lib/models/Xsite/Activity"), import("@/lib/models/Xsite/Vendor")]);
  const vendor = (await Vendor.findById(order.vendorId).select("shopName").lean()) as { shopName?: string } | null;
  const shopName = vendor?.shopName ?? "The shop";
  const byShop = VENDOR_EVENTS.includes(event);
  const now = new Date().toISOString();
  await Activity.create({
    user: byShop
      ? { userId: String(order.vendorId), fullName: shopName }
      : { userId: order.placedByAccountId ?? String(order.clientId), fullName: order.placedByName || "Your team" },
    clientId: String(order.clientId),
    ...(order.projectId ? { projectId: String(order.projectId) } : {}),
    ...(order.sectionId ? { sectionId: String(order.sectionId) } : {}),
    activityType: "other",
    category: "material",
    action: event === "placed" || event === "requested" ? "create" : event === "received" || event === "partially_received" ? "add" : "update",
    description: activityDescription(order, event, shopName),
    ...(order.closedReason && ["rejected", "cancelled_by_builder", "cancelled_by_vendor", "request_declined", "shortfall_closed"].includes(event)
      ? { message: order.closedReason }
      : {}),
    metadata: { kind: "material_order", orderId: String(order._id), orderNo: order.orderNo, event },
    date: now,
  });
}
