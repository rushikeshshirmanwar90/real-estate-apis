import { Types } from "mongoose";
import type { UserSession } from "@/lib/auth/session";
import { MaterialOrder } from "@/lib/models/Xsite/MaterialOrder";
import { Vendor } from "@/lib/models/Xsite/Vendor";
import { VendorReport } from "@/lib/models/Xsite/VendorReport";
import { VendorReview } from "@/lib/models/Xsite/VendorReview";
import { logger } from "@/lib/utils/logger";

// Trust and safety for the open marketplace (Xsite-Vendor-Plan.md step 25):
// ratings after received orders, reports from builders, and badges.
//
// Reports: one per builder company and shop. When REPORT_HOLD_THRESHOLD different
// builders have reported a shop since the super-admin last reviewed it, the shop
// is put on hold: hidden from every builder search and new order, but the vendor
// can still log in and finish open orders. The super-admin then clears the reports
// or suspends the shop (PATCH /api/super-admin/vendors/[id]).

/** Plan default; the plan asks whether 3 is right */
export const REPORT_HOLD_THRESHOLD = 3;
/** Days after going live that a shop shows the "New" badge */
export const NEW_VENDOR_DAYS = 30;

type Fail = { ok: false; status: number; message: string; field?: string };
const fail = (status: number, message: string, field?: string): Fail => ({ ok: false, status, message, ...(field ? { field } : {}) });
const isId = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{24}$/i.test(v);

// ─── Reviews ────────────────────────────────────────────────────────────────

export async function submitReview(
  session: UserSession,
  body: Record<string, unknown>
): Promise<{ ok: true; review: { rating: number; onTime: boolean; qualityOk: boolean; comment: string | null } } | Fail> {
  if (!isId(body.orderId)) return fail(400, "orderId is required", "orderId");
  const rating = Number(body.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) return fail(400, "Choose 1 to 5 stars", "rating");
  if (typeof body.onTime !== "boolean") return fail(400, "Say whether it came on time", "onTime");
  if (typeof body.qualityOk !== "boolean") return fail(400, "Say whether the quality was fine", "qualityOk");
  const comment = typeof body.comment === "string" ? body.comment.trim().replace(/\s+/g, " ").slice(0, 1000) : "";

  const order = (await MaterialOrder.findById(body.orderId).select("clientId vendorId status reviewedAt").lean()) as {
    _id: unknown;
    clientId: unknown;
    vendorId: unknown;
    status: string;
    reviewedAt?: Date;
  } | null;
  if (!order || !session.clientIds.includes(String(order.clientId))) return fail(404, "Order not found");
  if (order.status !== "received") return fail(409, "You can rate the shop once the order is received");
  if (order.reviewedAt) return fail(409, "This order has already been rated");

  try {
    await VendorReview.create({
      vendorId: order.vendorId,
      orderId: order._id,
      clientId: order.clientId,
      byUserId: session.loginUserId,
      rating,
      onTime: body.onTime,
      qualityOk: body.qualityOk,
      ...(comment ? { comment } : {}),
    });
  } catch (error) {
    if ((error as { code?: number }).code === 11000) return fail(409, "This order has already been rated");
    throw error;
  }

  // New average from the old one in the same write, so two reviews at once both count
  const count = { $ifNull: ["$ratingCount", 0] };
  await Vendor.updateOne({ _id: order.vendorId }, [
    {
      $set: {
        ratingAvg: { $round: [{ $divide: [{ $add: [{ $multiply: [{ $ifNull: ["$ratingAvg", 0] }, count] }, rating] }, { $add: [count, 1] }] }, 2] },
        ratingCount: { $add: [count, 1] },
      },
    },
  ]);
  await MaterialOrder.updateOne({ _id: order._id }, { $set: { reviewedAt: new Date() } });
  return { ok: true, review: { rating, onTime: body.onTime as boolean, qualityOk: body.qualityOk as boolean, comment: comment || null } };
}

/** A shop's reviews, newest first. Who wrote them is never shown. */
export async function listReviews(vendorId: string, page: number, limit: number) {
  const filter = { vendorId: new Types.ObjectId(vendorId) };
  const [rows, total, vendor] = await Promise.all([
    VendorReview.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).select("rating onTime qualityOk comment createdAt").lean(),
    VendorReview.countDocuments(filter),
    Vendor.findById(vendorId).select("shopName ratingAvg ratingCount").lean() as Promise<{ shopName?: string; ratingAvg?: number; ratingCount?: number } | null>,
  ]);
  return {
    shopName: vendor?.shopName ?? null,
    ratingAvg: vendor?.ratingAvg ?? 0,
    ratingCount: vendor?.ratingCount ?? 0,
    reviews: (rows as unknown as { rating: number; onTime: boolean; qualityOk: boolean; comment?: string; createdAt: Date }[]).map((r) => ({
      rating: r.rating,
      onTime: r.onTime,
      qualityOk: r.qualityOk,
      comment: r.comment ?? null,
      createdAt: r.createdAt,
    })),
    page,
    total,
    hasMore: page * limit < total,
  };
}

// ─── Reports ────────────────────────────────────────────────────────────────

export async function reportVendor(
  session: UserSession,
  body: Record<string, unknown>
): Promise<{ ok: true; held: boolean } | Fail> {
  if (!isId(body.vendorId)) return fail(400, "vendorId is required", "vendorId");
  const reason = typeof body.reason === "string" ? body.reason.trim().replace(/\s+/g, " ").slice(0, 1000) : "";
  if (reason.length < 10) return fail(400, "Tell us what went wrong (at least a few words)", "reason");
  const clientId = typeof body.clientId === "string" ? body.clientId : session.clientIds[0];
  if (!session.clientIds.includes(clientId)) return fail(403, "You don't have access to this company's data");

  const vendor = (await Vendor.findById(body.vendorId).select("_id reportsClearedAt reportHoldAt").lean()) as {
    _id: unknown;
    reportsClearedAt?: Date;
    reportHoldAt?: Date;
  } | null;
  if (!vendor) return fail(404, "Shop not found");

  let orderId: string | undefined;
  if (body.orderId !== undefined && body.orderId !== null && body.orderId !== "") {
    if (!isId(body.orderId)) return fail(400, "orderId isn't valid", "orderId");
    const ok = await MaterialOrder.exists({ _id: body.orderId, clientId, vendorId: body.vendorId });
    if (!ok) return fail(404, "Order not found");
    orderId = body.orderId;
  }

  const filter = { vendorId: new Types.ObjectId(body.vendorId), clientId: new Types.ObjectId(clientId) };
  const before = await VendorReport.exists(filter);
  await VendorReport.updateOne(
    filter,
    { $set: { reason, byUserId: session.loginUserId, reportedAt: new Date(), ...(orderId ? { orderId } : {}) } },
    { upsert: true }
  );
  if (!before) await Vendor.updateOne({ _id: vendor._id }, { $inc: { reportCount: 1 } });

  // Different builders who reported since the last review
  const since = vendor.reportsClearedAt ? { reportedAt: { $gt: new Date(vendor.reportsClearedAt) } } : {};
  const builders = await VendorReport.countDocuments({ vendorId: filter.vendorId, ...since });
  let held = !!vendor.reportHoldAt;
  if (!held && builders >= REPORT_HOLD_THRESHOLD) {
    const res = await Vendor.updateOne({ _id: vendor._id, reportHoldAt: { $exists: false } }, { $set: { reportHoldAt: new Date() } });
    held = true;
    if (res.modifiedCount) logger.warn("Vendor hidden after reports, waiting for super-admin review", { vendorId: String(vendor._id), builders });
  }
  logger.info("Vendor reported", { vendorId: String(vendor._id), clientId, builders });
  return { ok: true, held };
}

/** Super-admin reviewed the reports: the shop shows again, and only new reports count from now */
export async function clearVendorReports(vendorId: string) {
  return Vendor.findOneAndUpdate(
    { _id: vendorId },
    { $set: { reportsClearedAt: new Date() }, $unset: { reportHoldAt: 1 } },
    { new: true, lean: true }
  );
}

// ─── Badges ─────────────────────────────────────────────────────────────────

export const isNewVendor = (liveAt: Date | string | undefined | null, now = new Date()) =>
  !!liveAt && now.getTime() - new Date(liveAt).getTime() < NEW_VENDOR_DAYS * 86_400_000;

/** Received orders per shop, for "120 orders completed" on shop cards */
export async function completedOrdersFor(vendorIds: string[]): Promise<Map<string, number>> {
  if (vendorIds.length === 0) return new Map();
  const rows = (await MaterialOrder.aggregate([
    { $match: { vendorId: { $in: vendorIds.map((id) => new Types.ObjectId(id)) }, status: "received" } },
    { $group: { _id: "$vendorId", n: { $sum: 1 } } },
  ])) as { _id: unknown; n: number }[];
  return new Map(rows.map((r) => [String(r._id), r.n]));
}
