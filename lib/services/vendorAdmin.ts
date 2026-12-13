import { render } from "@react-email/components";
import connect from "@/lib/db";
import { LoginUser } from "@/lib/models/Xsite/LoginUsers";
import { Vendor, VENDOR_STATUSES, type IVendor, type VendorStatus } from "@/lib/models/Xsite/Vendor";
import { tryGoLive } from "@/lib/services/vendorService";
import { transporter } from "@/lib/transporter";
import { logger } from "@/lib/utils/logger";
import { withOptionalTransaction } from "@/lib/utils/transaction-helper";
import { VendorAccountEmail, VendorLiveDigestEmail, type LiveVendorRow } from "@/components/mail/VendorEmails";

// Super-admin tools for vendor (shop) accounts, Xsite-Vendor-Plan.md step 7.
// Vendors go live without review (plan D2), so the super-admin needs to see them
// and stop bad ones: list, suspend, reactivate, and a daily list of new live shops.

const LIST_FIELDS =
  "shopName ownerName email phone gstin address.city address.state status createdAt liveAt suspendedAt suspendedReason ratingAvg ratingCount reportCount reportHoldAt";

type ListedVendor = Pick<
  IVendor,
  | "shopName" | "ownerName" | "email" | "phone" | "gstin" | "status" | "createdAt" | "liveAt"
  | "suspendedAt" | "suspendedReason" | "ratingAvg" | "ratingCount" | "reportCount" | "reportHoldAt"
> & { _id: unknown; address?: { city?: string; state?: string } };

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export interface VendorListQuery {
  status?: string | null;
  city?: string | null;
  q?: string | null;
  page?: number;
  limit?: number;
}

export const toVendorRow = (v: ListedVendor) => ({
  _id: String(v._id),
  shopName: v.shopName,
  ownerName: v.ownerName,
  email: v.email,
  phone: v.phone,
  gstin: v.gstin ?? null,
  city: v.address?.city ?? "",
  state: v.address?.state ?? "",
  status: v.status,
  createdAt: v.createdAt,
  liveAt: v.liveAt ?? null,
  suspendedAt: v.suspendedAt ?? null,
  suspendedReason: v.suspendedReason ?? null,
  ratingAvg: v.ratingAvg ?? 0,
  ratingCount: v.ratingCount ?? 0,
  reportCount: v.reportCount ?? 0,
  // Hidden from builders after 3 reports until cleared or suspended (step 25)
  reportHold: !!v.reportHoldAt,
  // Orders arrive in plan step 15; null = not tracked yet
  orderCount: null as number | null,
});

/** Vendors for the super-admin list: most-reported first, then newest. */
export const listVendors = async (query: VendorListQuery) => {
  await connect();
  const page = Math.max(1, Math.floor(query.page ?? 1));
  const limit = Math.min(100, Math.max(1, Math.floor(query.limit ?? 50)));

  const filter: Record<string, unknown> = {};
  if (query.status && (VENDOR_STATUSES as string[]).includes(query.status)) filter.status = query.status;
  const city = query.city?.trim().slice(0, 80);
  if (city) filter["address.city"] = { $regex: `^${escapeRegex(city)}$`, $options: "i" };
  const q = query.q?.trim().slice(0, 100);
  if (q) {
    const rx = { $regex: escapeRegex(q), $options: "i" };
    filter.$or = [{ shopName: rx }, { ownerName: rx }, { email: rx }, { phone: rx }, { gstin: rx }];
  }

  const [rows, total, statusCounts] = await Promise.all([
    Vendor.find(filter)
      .select(LIST_FIELDS)
      .sort({ reportCount: -1, createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    Vendor.countDocuments(filter),
    Vendor.aggregate<{ _id: VendorStatus; n: number }>([{ $group: { _id: "$status", n: { $sum: 1 } } }]),
  ]);

  const counts = { setup: 0, active: 0, suspended: 0 } as Record<VendorStatus, number>;
  for (const c of statusCounts) if (c._id in counts) counts[c._id] = c.n;

  return {
    vendors: (rows as unknown as ListedVendor[]).map(toVendorRow),
    total,
    page,
    limit,
    counts,
  };
};

export type SuspensionResult =
  | { ok: true; vendor: ReturnType<typeof toVendorRow>; message: string }
  | { ok: false; status: number; message: string };

const sendAccountEmail = async (
  to: string,
  props: { kind: "suspended" | "reactivated"; shopName: string; reason?: string; isLive?: boolean }
) => {
  try {
    const html = await render(VendorAccountEmail(props));
    await transporter.sendMail({
      from: `"Xsite" <${process.env.SMTP_USER}>`,
      to,
      subject: props.kind === "suspended" ? `${props.shopName} has been suspended on Xsite` : `${props.shopName} is active on Xsite again`,
      html,
    });
    return true;
  } catch (error) {
    // The status change stands even if the email fails
    logger.error("Failed to send vendor account email", { to, kind: props.kind, error: String(error) });
    return false;
  }
};

/**
 * Suspend: hides the shop from builders, signs the vendor out of every device
 * (tokenVersion bump), and blocks login with the reason. Reactivate: back to
 * "setup", then straight to live if the email and GSTIN are still in order.
 * The vendor is emailed either way (push for vendors comes with plan step 23).
 */
export const setVendorSuspension = async (
  vendorId: string,
  action: "suspend" | "reactivate",
  reason?: string
): Promise<SuspensionResult> => {
  await connect();
  const vendor = (await Vendor.findById(vendorId).select("email shopName status").lean()) as
    | (Pick<IVendor, "email" | "shopName" | "status"> & { _id: unknown })
    | null;
  if (!vendor) return { ok: false, status: 404, message: "Vendor not found" };

  if (action === "suspend") {
    if (vendor.status === "suspended") return { ok: false, status: 409, message: "This vendor is already suspended" };

    const changed = await withOptionalTransaction(async (session) => {
      const opts = session ? { session } : {};
      const res = await Vendor.updateOne(
        { _id: vendor._id, status: { $ne: "suspended" } },
        { $set: { status: "suspended", suspendedAt: new Date(), suspendedReason: reason } },
        opts
      );
      if (res.modifiedCount === 0) return false;
      // Signs the vendor out everywhere; login itself is refused while suspended
      await LoginUser.updateOne({ email: vendor.email }, { $inc: { tokenVersion: 1 } }, opts);
      return true;
    });
    if (!changed) return { ok: false, status: 409, message: "This vendor is already suspended" };

    logger.warn("Vendor suspended by super-admin", { vendorId: String(vendor._id), email: vendor.email, reason });
    const emailed = await sendAccountEmail(vendor.email, { kind: "suspended", shopName: vendor.shopName, reason });
    const row = await Vendor.findById(vendor._id).select(LIST_FIELDS).lean();
    return {
      ok: true,
      vendor: toVendorRow(row as unknown as ListedVendor),
      message: emailed ? "Vendor suspended and emailed" : "Vendor suspended (the email could not be sent)",
    };
  }

  // reactivate
  if (vendor.status !== "suspended") return { ok: false, status: 409, message: "This vendor is not suspended" };
  const res = await Vendor.updateOne(
    { _id: vendor._id, status: "suspended" },
    { $set: { status: "setup" }, $unset: { suspendedAt: 1, suspendedReason: 1 } }
  );
  if (res.modifiedCount === 0) return { ok: false, status: 409, message: "This vendor is not suspended" };

  const { status } = await tryGoLive(vendor._id);
  logger.info("Vendor reactivated by super-admin", { vendorId: String(vendor._id), email: vendor.email, status });
  const emailed = await sendAccountEmail(vendor.email, {
    kind: "reactivated",
    shopName: vendor.shopName,
    isLive: status === "active",
  });
  const row = await Vendor.findById(vendor._id).select(LIST_FIELDS).lean();
  return {
    ok: true,
    vendor: toVendorRow(row as unknown as ListedVendor),
    message: `Vendor reactivated${status === "active" ? " and live again" : " (not live until a valid GSTIN is added)"}${emailed ? "" : " — the email could not be sent"}`,
  };
};

// ---------------------------------------------------------------------------
// Daily digest of vendors that went live (India time)
// ---------------------------------------------------------------------------

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Start (UTC instant) of the India calendar day that contains `at`. */
export const startOfIstDay = (at: Date) => {
  const ist = new Date(at.getTime() + IST_OFFSET_MS);
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - IST_OFFSET_MS);
};

/**
 * The India day to report: `day` (YYYY-MM-DD) when given, otherwise the day
 * before `now`. The cron runs just after midnight India time, so the whole
 * previous day is in.
 */
export const digestWindow = (now: Date, day?: string | null) => {
  if (day && /^\d{4}-\d{2}-\d{2}$/.test(day)) {
    const start = new Date(Date.parse(`${day}T00:00:00Z`) - IST_OFFSET_MS);
    if (!Number.isNaN(start.getTime())) return { start, end: new Date(start.getTime() + DAY_MS) };
  }
  const end = startOfIstDay(now);
  return { start: new Date(end.getTime() - DAY_MS), end };
};

const istLabel = (d: Date, withTime = false) =>
  d.toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "numeric",
    month: "short",
    year: "numeric",
    ...(withTime ? { hour: "2-digit", minute: "2-digit" } : {}),
  });

export const sendLiveVendorDigest = async (now = new Date(), day?: string | null) => {
  await connect();
  const { start, end } = digestWindow(now, day);
  const dayLabel = istLabel(start);

  const rows = (await Vendor.find({ liveAt: { $gte: start, $lt: end } })
    .select("shopName ownerName email phone gstin address.city liveAt")
    .sort({ liveAt: 1 })
    .lean()) as unknown as Array<ListedVendor & { liveAt: Date }>;

  if (rows.length === 0) {
    logger.info("Vendor live digest: no new live vendors", { day: dayLabel });
    return { day: dayLabel, count: 0, sent: false };
  }

  const to = process.env.SUPER_ADMIN_EMAIL?.trim();
  if (!to) {
    logger.error("Vendor live digest: SUPER_ADMIN_EMAIL is not set", { day: dayLabel, count: rows.length });
    return { day: dayLabel, count: rows.length, sent: false };
  }

  const vendors: LiveVendorRow[] = rows.map((v) => ({
    shopName: v.shopName,
    ownerName: v.ownerName,
    email: v.email,
    phone: v.phone,
    city: v.address?.city ?? "",
    gstin: v.gstin ?? "",
    liveAt: istLabel(new Date(v.liveAt), true),
  }));

  const html = await render(VendorLiveDigestEmail({ dayLabel, vendors }));
  await transporter.sendMail({
    from: `"Xsite" <${process.env.SMTP_USER}>`,
    to,
    subject: `${vendors.length} new shop${vendors.length === 1 ? "" : "s"} live on Xsite — ${dayLabel}`,
    html,
  });
  logger.info("Vendor live digest sent", { day: dayLabel, count: vendors.length });
  return { day: dayLabel, count: vendors.length, sent: true };
};
