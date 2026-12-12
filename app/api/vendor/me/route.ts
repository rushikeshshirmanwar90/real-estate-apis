import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { requireVendor } from "@/lib/auth/vendor";
import { Vendor, type IVendor } from "@/lib/models/Xsite/Vendor";
import { VendorProduct } from "@/lib/models/Xsite/VendorProduct";
import { fieldErrorResponse, parseVendorDetails, type VendorDetailsInput } from "@/lib/services/vendorInput";
import { goLiveBlocker, tryGoLive } from "@/lib/services/vendorService";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

/**
 * The signed-in vendor's own shop (Xsite-Vendor-Plan.md; the minimal version of
 * step 13, brought forward for Phase 1 so a vendor can add a GSTIN and go live).
 *
 * GET   — the shop profile plus `summary` (step 13): product, low-stock and
 *         out-of-stock counts, the products that most need stock, and order
 *         counts. Used by the app after login (functions/login.ts getUser), on
 *         refresh and by the Home tab. Shape matches what the app stores as "user".
 * PATCH — edit shop details, GSTIN, address, map location, categories, delivery
 *         radius, minimum order, delivery charge, UPI ID and bank details. Email
 *         can't be changed here. Runs tryGoLive after every save, so adding a
 *         valid GSTIN takes the vendor live at once.
 *
 * The vendor is always taken from the login token, never from the request.
 * The bank account number is never sent back: only its last 4 digits.
 * Orders arrive in Phase 3; until then their counts are 0.
 */

const PROFILE_FIELDS =
  "shopName ownerName email phone gstin address location categories deliveryRadiusKm minOrderValue deliveryCharge upiId +bank status emailVerifiedAt liveAt createdAt";

type ProfileVendor = Pick<
  IVendor,
  | "shopName" | "ownerName" | "email" | "phone" | "gstin" | "address" | "location" | "categories"
  | "deliveryRadiusKm" | "minOrderValue" | "deliveryCharge" | "upiId" | "bank" | "status" | "emailVerifiedAt" | "liveAt" | "createdAt"
> & { _id: unknown };

const LOW_STOCK_LIST = 5;

/** Counts for the Home tab. Orders don't exist until Phase 3. */
const shopSummary = async (vendorId: string) => {
  const active = { vendorId, isActive: true };
  const [products, lowStock, outOfStock, needStock] = await Promise.all([
    VendorProduct.countDocuments(active),
    VendorProduct.countDocuments({ ...active, status: "low" }),
    VendorProduct.countDocuments({ ...active, status: "out" }),
    // "low" sorts before "out": running low first, then empty
    VendorProduct.find({ ...active, status: { $in: ["low", "out"] } })
      .select("name size unit qtyOnHand reorderLevel status")
      .sort({ status: 1, name: 1 })
      .limit(LOW_STOCK_LIST)
      .lean() as unknown as Promise<
      { _id: unknown; name: string; size?: string; unit: string; qtyOnHand: number; reorderLevel: number; status: string }[]
    >,
  ]);
  return {
    products,
    lowStock,
    outOfStock,
    needStock: needStock.map((p) => ({
      _id: String(p._id),
      name: p.name,
      size: p.size ?? null,
      unit: p.unit,
      qtyOnHand: p.qtyOnHand,
      reorderLevel: p.reorderLevel,
      status: p.status,
    })),
    ordersEnabled: false,
    newOrders: 0,
    toDispatch: 0,
    /** paise */
    salesThisMonth: 0,
  };
};

const toProfile = (vendor: ProfileVendor) => ({
  _id: String(vendor._id),
  vendorId: String(vendor._id),
  userType: "vendor",
  email: vendor.email,
  shopName: vendor.shopName,
  ownerName: vendor.ownerName,
  phoneNumber: vendor.phone,
  gstin: vendor.gstin ?? null,
  address: vendor.address,
  location: vendor.location?.coordinates
    ? { longitude: vendor.location.coordinates[0], latitude: vendor.location.coordinates[1] }
    : null,
  categories: vendor.categories ?? [],
  deliveryRadiusKm: vendor.deliveryRadiusKm,
  minOrderValue: vendor.minOrderValue ?? 0,
  deliveryCharge: vendor.deliveryCharge ?? 0,
  upiId: vendor.upiId ?? null,
  // Never the full account number
  bank: vendor.bank?.account
    ? { name: vendor.bank.name ?? null, ifsc: vendor.bank.ifsc ?? null, accountLast4: vendor.bank.account.slice(-4) }
    : null,
  status: vendor.status,
  // What the app's "go live" banner asks for; null once live
  goLiveBlocker: vendor.status === "setup" ? goLiveBlocker(vendor) : null,
  emailVerified: !!vendor.emailVerifiedAt,
  liveAt: vendor.liveAt ?? null,
  // Vendors are never part of a builder company
  clientId: null,
  createdAt: vendor.createdAt,
});

export async function GET(req: NextRequest) {
  const session = await requireVendor(req);
  if (session instanceof Response) return session;

  try {
    await connect();
    const vendor = (await Vendor.findById(session.vendorId).select(PROFILE_FIELDS).lean()) as ProfileVendor | null;
    if (!vendor) return errorResponse("Shop not found for this account. Please contact support.", 404);
    const summary = await shopSummary(session.vendorId);
    return successResponse({ ...toProfile(vendor), summary }, "Vendor profile");
  } catch (error) {
    logger.error("GET /api/vendor/me error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to load your shop", 500, error);
  }
}

export async function PATCH(req: NextRequest) {
  const session = await requireVendor(req);
  if (session instanceof Response) return session;

  let body: VendorDetailsInput & Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return errorResponse("Invalid request body", 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return errorResponse("Invalid request body", 400);
  if ("email" in body) {
    return fieldErrorResponse("email", "Email can't be changed here. Please contact Xsite support.");
  }

  try {
    await connect();
    const current = (await Vendor.findById(session.vendorId).select("status gstin address +bank").lean()) as Pick<
      IVendor,
      "status" | "gstin" | "address" | "bank"
    > & { _id: unknown } | null;
    if (!current) return errorResponse("Shop not found for this account. Please contact support.", 404);

    const parsed = parseVendorDetails(body, {
      partial: true,
      existing: { state: current.address?.state, gstin: current.gstin, bankAccount: current.bank?.account ?? null },
    });
    if (!parsed.ok) return fieldErrorResponse(parsed.field, parsed.message);
    const changes = parsed.value;

    if (Object.keys(changes).length === 0) {
      return errorResponse("Nothing to update", 400);
    }

    // A live shop must keep a GSTIN (plan D3); it can change it, not remove it
    if (changes.gstin === null && current.status === "active") {
      return fieldErrorResponse("gstin", "A live shop needs a GSTIN. You can change it, but not remove it.");
    }

    if (changes.gstin && changes.gstin !== current.gstin) {
      const taken = await Vendor.exists({ gstin: changes.gstin, _id: { $ne: current._id } });
      if (taken) return fieldErrorResponse("gstin", "This GSTIN is already used by another shop on Xsite.", 409);
    }

    // null means "remove": GSTIN (shops in setup only), UPI ID, bank details
    const set: Record<string, unknown> = {};
    const unset: Record<string, 1> = {};
    for (const [key, value] of Object.entries(changes)) {
      if (value === null && (key === "gstin" || key === "upiId" || key === "bank")) unset[key] = 1;
      else set[key] = value;
    }
    const update: Record<string, unknown> = {};
    if (Object.keys(set).length) update.$set = set;
    if (Object.keys(unset).length) update.$unset = unset;

    await Vendor.updateOne({ _id: current._id }, update, { runValidators: true });
    const { wentLive } = await tryGoLive(current._id);

    const vendor = (await Vendor.findById(current._id).select(PROFILE_FIELDS).lean()) as ProfileVendor | null;
    if (!vendor) return errorResponse("Shop not found for this account. Please contact support.", 404);
    const summary = await shopSummary(String(current._id));
    logger.info("Vendor profile updated", {
      vendorId: String(current._id),
      fields: Object.keys(changes),
      wentLive,
    });

    return successResponse(
      { ...toProfile(vendor), summary, wentLive },
      wentLive ? "Your shop is now live. Builders near you can find it." : "Shop details saved"
    );
  } catch (caught: unknown) {
    const error = (caught ?? {}) as { code?: number; name?: string; errors?: Record<string, { message?: string }> };
    if (error.code === 11000) {
      return fieldErrorResponse("gstin", "This GSTIN is already used by another shop on Xsite.", 409);
    }
    if (error.name === "ValidationError") {
      const first = Object.values(error.errors ?? {})[0];
      return errorResponse(first?.message || "Some shop details are not valid", 400);
    }
    logger.error("PATCH /api/vendor/me error", { error: caught instanceof Error ? caught.message : String(caught) });
    return errorResponse("Failed to save your shop details", 500, caught);
  }
}
