import type { ClientSession } from "mongoose";
import connect from "@/lib/db";
import { Vendor, type IVendor, type VendorStatus } from "@/lib/models/Xsite/Vendor";
import { checkGstin } from "@/lib/utils/gstin";
import { logger } from "@/lib/utils/logger";

// Vendor rules shared by sign-up, password set-up, login and profile edits
// (Xsite-Vendor-Plan.md, steps 3-4).

/**
 * What a vendor can sell. Default list from the materials dataset (plan step 5).
 * The app shows these as chips; sign-up refuses anything else.
 */
export const VENDOR_CATEGORIES = [
  "Cement",
  "Aggregates",
  "Bricks & Blocks",
  "Steel",
  "Chemicals",
  "Wood & Plywood",
  "Plumbing",
  "Electrical",
  "Tiles & Stone",
  "Paints",
  "Hardware",
  "Roofing",
  "Glass & Aluminium",
  "Tools & Safety",
] as const;

type LeanVendor = Pick<IVendor, "email" | "status" | "gstin" | "address" | "emailVerifiedAt" | "liveAt"> & { _id: unknown };

/**
 * Why a vendor in "setup" isn't live yet, or null when nothing is missing.
 * A shop goes live the moment its owner logs in: a vendor can only have a
 * password after verifying the email by OTP, so logging in proves the account.
 * The GSTIN is optional. When one is saved it must still be valid; builders see
 * a "GST registered" badge for it.
 */
export const goLiveBlocker = (vendor: {
  emailVerifiedAt?: Date | null;
  gstin?: string | null;
  address?: { state?: string } | null;
}): string | null => {
  if (!vendor.emailVerifiedAt) return "Verify your email";
  if (!vendor.gstin) return null;
  const check = checkGstin(vendor.gstin, vendor.address?.state);
  return check.ok ? null : check.reason;
};

/**
 * Plan decisions D2/D3: nobody reviews vendors. A vendor in "setup" goes live
 * ("active") as soon as the email is verified, which logging in guarantees.
 * Run after the password is set, at login, when the app reads the shop
 * (GET /api/vendor/me) and after every profile save.
 * Never changes an active or suspended vendor. Safe to call any number of times.
 */
export const tryGoLive = async (
  vendorId: unknown,
  session?: ClientSession
): Promise<{ status: VendorStatus | null; wentLive: boolean }> => {
  await connect();
  const vendor = (await Vendor.findById(vendorId, null, session ? { session } : undefined).lean()) as LeanVendor | null;
  if (!vendor) return { status: null, wentLive: false };
  if (vendor.status !== "setup" || goLiveBlocker(vendor)) {
    return { status: vendor.status, wentLive: false };
  }

  // Conditional update: only one caller can move it from setup, and a suspension
  // that lands in between is never overwritten. A reactivated vendor keeps the
  // date it first went live (the "new vendor" badge counts from it, plan step 25).
  const updated = (await Vendor.findOneAndUpdate(
    { _id: vendor._id, status: "setup" },
    { $set: { status: "active", ...(vendor.liveAt ? {} : { liveAt: new Date() }) } },
    { new: true, ...(session ? { session } : {}) }
  ).lean()) as LeanVendor | null;

  if (!updated) {
    const current = (await Vendor.findById(vendor._id).select("status").lean()) as Pick<LeanVendor, "status"> | null;
    return { status: current?.status ?? null, wentLive: false };
  }

  logger.info("Vendor went live", { vendorId: String(vendor._id), email: vendor.email });

  // Builders who invited this shop get it as a favourite (plan step 14). Loaded
  // here, not at the top, because vendorLinks itself uses this module.
  const { claimInvitesForVendor } = await import("@/lib/services/vendorLinks");
  await claimInvitesForVendor({ _id: vendor._id, email: vendor.email, phone: (vendor as { phone?: string }).phone });

  return { status: "active", wentLive: true };
};

/**
 * Called when a vendor sets a password. /api/password only accepts the token from
 * a correct email OTP, so this proves they own the email. Then tries to go live.
 */
export const markVendorEmailVerified = async (email: string) => {
  await connect();
  const normalized = email.trim().toLowerCase();
  const vendor = (await Vendor.findOneAndUpdate(
    { email: normalized, emailVerifiedAt: { $exists: false } },
    { $set: { emailVerifiedAt: new Date() } },
    { new: true }
  )
    .select("_id")
    .lean()) as Pick<LeanVendor, "_id"> | null;

  const target =
    vendor ?? ((await Vendor.findOne({ email: normalized }).select("_id").lean()) as Pick<LeanVendor, "_id"> | null);
  if (!target) {
    logger.error("Vendor login has no Vendor record", { email });
    return { status: null, wentLive: false };
  }
  return tryGoLive(target._id);
};
