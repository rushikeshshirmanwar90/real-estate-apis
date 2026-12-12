import connect from "@/lib/db";
import { VendorInvite } from "@/lib/models/Xsite/VendorInvite";
import { VendorLink } from "@/lib/models/Xsite/VendorLink";
import { logger } from "@/lib/utils/logger";

// Builder ↔ shop relationships (Xsite-Vendor-Plan.md step 14): links made by an
// invite or a first order, running order totals, and blocks.

/** Where an invited supplier downloads the app. XSITE_APP_URL overrides it. */
export const appDownloadUrl = (): string =>
  process.env.XSITE_APP_URL || "https://play.google.com/store/apps/details?id=com.codewithrushi.xsite";

/**
 * An Indian mobile number as 10 digits, or null. Accepts spaces, dashes and a
 * +91 / 91 / 0 prefix, the way people paste numbers from their contacts.
 */
export const normalizeIndianMobile = (input: unknown): string | null => {
  if (typeof input !== "string" && typeof input !== "number") return null;
  let digits = String(input).replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  return /^[6-9]\d{9}$/.test(digits) ? digits : null;
};

const isDuplicateKey = (error: unknown) => (error as { code?: number } | null)?.code === 11000;

/** Make the builder's link to a shop a favourite, creating it if needed. */
export const favouriteLink = async (vendorId: unknown, clientId: unknown, source: "invite" | "order" = "invite") => {
  const run = () =>
    VendorLink.updateOne(
      { vendorId, clientId },
      { $set: { isFavourite: true }, $setOnInsert: { source } },
      { upsert: true, setDefaultsOnInsert: true }
    );
  try {
    await run();
  } catch (error) {
    // Two requests creating the same link at once: the second one just updates it
    if (!isDuplicateKey(error)) throw error;
    await run();
  }
};

/**
 * When a shop goes live: every builder that invited it (same phone or email)
 * gets it as a favourite supplier, and those invites are marked "joined".
 * Never throws; going live must not fail because of an invite.
 */
export const joinInvitesForVendor = async (vendor: { _id: unknown; phone?: string; email?: string }): Promise<number> => {
  try {
    await connect();
    const or: Record<string, string>[] = [];
    if (vendor.phone) or.push({ phone: vendor.phone });
    if (vendor.email) or.push({ email: vendor.email.toLowerCase() });
    if (!or.length) return 0;

    const invites = (await VendorInvite.find({ status: "sent", $or: or }).select("_id clientId").lean()) as unknown as {
      _id: unknown;
      clientId: unknown;
    }[];
    if (!invites.length) return 0;

    const joinedAt = new Date();
    for (const invite of invites) {
      await favouriteLink(vendor._id, invite.clientId, "invite");
    }
    await VendorInvite.updateMany(
      { _id: { $in: invites.map((i) => i._id) }, status: "sent" },
      { $set: { status: "joined", vendorId: vendor._id, joinedAt } }
    );
    logger.info("Invited supplier joined", { vendorId: String(vendor._id), builders: invites.length });
    return invites.length;
  } catch (error) {
    logger.error("Failed to link invited supplier", { vendorId: String(vendor._id), error: String(error) });
    return 0;
  }
};

/**
 * Who blocked whom between a builder and a shop, or null when they can trade.
 * Step 17 refuses an order when this is not null.
 */
export const orderBlock = async (vendorId: unknown, clientId: unknown): Promise<"builder" | "vendor" | null> => {
  const link = (await VendorLink.findOne({ vendorId, clientId }).select("blockedByClient blockedByVendor").lean()) as {
    blockedByClient?: boolean;
    blockedByVendor?: boolean;
  } | null;
  if (link?.blockedByVendor) return "vendor";
  if (link?.blockedByClient) return "builder";
  return null;
};

/**
 * Count a received order on the link, creating the link on the builder's first
 * order with this shop (step 17). `value` is the order total in paise.
 */
export const recordOrderOnLink = async (vendorId: unknown, clientId: unknown, value: number, at: Date = new Date()) => {
  const run = () =>
    VendorLink.updateOne(
      { vendorId, clientId },
      { $inc: { orderCount: 1, totalValue: Math.max(0, Math.round(value)) }, $set: { lastOrderAt: at }, $setOnInsert: { source: "order" } },
      { upsert: true, setDefaultsOnInsert: true }
    );
  try {
    await run();
  } catch (error) {
    if (!isDuplicateKey(error)) throw error;
    await run();
  }
  // An invite-made link gets its first order date now
  await VendorLink.updateOne({ vendorId, clientId, firstOrderAt: { $exists: false } }, { $set: { firstOrderAt: at } });
};
