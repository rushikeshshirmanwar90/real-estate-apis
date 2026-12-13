import { NextResponse } from "next/server";
import { DEFAULT_DELIVERY_RADIUS_KM } from "@/lib/models/Xsite/Vendor";
import { VENDOR_CATEGORIES } from "@/lib/services/vendorService";
import { checkGstin, normalizeGstin, normalizeState } from "@/lib/utils/gstin";
import { sanitizeInput } from "@/lib/utils/validation";

// Checks for the shop details a vendor sends at sign-up (POST /api/vendor/register)
// and when editing their profile (PATCH /api/vendor/me), so both apply the same rules.
// Every error names its field, so the app can show it under the right input.

export type VendorField =
  | "email"
  | "shopName"
  | "ownerName"
  | "phone"
  | "gstin"
  | "address.line"
  | "address.city"
  | "address.state"
  | "address.pincode"
  | "location"
  | "categories"
  | "deliveryRadiusKm"
  | "minOrderValue"
  | "deliveryCharge"
  | "upiId"
  | "bank.name"
  | "bank.account"
  | "bank.ifsc";

export interface VendorDetailsInput {
  shopName?: unknown;
  ownerName?: unknown;
  phone?: unknown;
  gstin?: unknown;
  address?: { line?: unknown; city?: unknown; state?: unknown; pincode?: unknown } | null;
  location?: { latitude?: unknown; longitude?: unknown } | null;
  categories?: unknown;
  deliveryRadiusKm?: unknown;
  /** Paise. Edits only (plan step 13), like the three below. */
  minOrderValue?: unknown;
  deliveryCharge?: unknown;
  upiId?: unknown;
  bank?: { name?: unknown; account?: unknown; ifsc?: unknown } | null;
}

export interface VendorDetails {
  shopName: string;
  ownerName: string;
  phone: string;
  /** undefined = no GSTIN; null (edits only) = remove the saved one */
  gstin?: string | null;
  address: { line: string; city: string; state: string; pincode: string };
  location: { type: "Point"; coordinates: [number, number] };
  categories: string[];
  deliveryRadiusKm: number;
  /** paise; 0 = none */
  minOrderValue?: number;
  /** paise; 0 = free delivery */
  deliveryCharge?: number;
  /** null (edits only) = remove the saved one */
  upiId?: string | null;
  bank?: { name: string; account: string; ifsc: string } | null;
}

export type ParseResult<T> = { ok: true; value: T } | { ok: false; field: VendorField; message: string };

// Rough box around India: catches a missing pin or latitude/longitude swapped
const INDIA_BOUNDS = { minLat: 6, maxLat: 38, minLng: 68, maxLng: 98 };

export const cleanText = (value: unknown, max: number): string =>
  typeof value === "string" ? sanitizeInput(value).replace(/\s+/g, " ").slice(0, max) : "";

const toNumber = (value: unknown): number | null => {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};

const isCategory = (c: unknown): c is (typeof VENDOR_CATEGORIES)[number] =>
  typeof c === "string" && (VENDOR_CATEGORIES as readonly string[]).includes(c);

const fail = (field: VendorField, message: string) => ({ ok: false as const, field, message });

/** 400 response that also says which field is wrong */
export const fieldErrorResponse = (field: VendorField, message: string, status = 400) =>
  NextResponse.json({ success: false, message, field }, { status });

const has = (body: object, key: string) => Object.prototype.hasOwnProperty.call(body, key);

/**
 * Checks shop details. With `partial`, only the keys present are checked and
 * returned (for edits); otherwise every required detail must be there (sign-up).
 * `existing` gives the saved state and GSTIN, so an edit to one is checked
 * against the other.
 */
export function parseVendorDetails(
  body: VendorDetailsInput,
  options: { partial: true; existing: { state: string; gstin?: string | null } }
): ParseResult<Partial<VendorDetails>>;
export function parseVendorDetails(body: VendorDetailsInput, options?: { partial?: false }): ParseResult<VendorDetails>;
export function parseVendorDetails(
  body: VendorDetailsInput,
  options: { partial?: boolean; existing?: { state: string; gstin?: string | null } } = {}
): ParseResult<Partial<VendorDetails>> {
  const partial = !!options.partial;
  const want = (key: keyof VendorDetailsInput) => !partial || has(body, key);
  const out: Partial<VendorDetails> = {};

  if (want("shopName")) {
    const shopName = cleanText(body.shopName, 120);
    if (shopName.length < 2) return fail("shopName", "Enter your shop name");
    out.shopName = shopName;
  }

  if (want("ownerName")) {
    const ownerName = cleanText(body.ownerName, 120);
    if (ownerName.length < 2) return fail("ownerName", "Enter the owner's name");
    out.ownerName = ownerName;
  }

  if (want("phone")) {
    const phone = String(body.phone ?? "").replace(/[\s-]/g, "").replace(/^(\+91|0)/, "");
    if (!/^\d{10}$/.test(phone)) return fail("phone", "Enter a 10-digit phone number");
    out.phone = phone;
  }

  if (want("address")) {
    const address = body.address && typeof body.address === "object" ? body.address : {};
    const line = cleanText(address.line, 300);
    const city = cleanText(address.city, 80);
    const state = normalizeState(address.state);
    const pincode = String(address.pincode ?? "").trim();
    if (!line) return fail("address.line", "Enter the shop address");
    if (!city) return fail("address.city", "Enter the city");
    if (!state) return fail("address.state", "Choose the shop's state");
    if (!/^[1-9]\d{5}$/.test(pincode)) return fail("address.pincode", "Enter a 6-digit pin code");
    out.address = { line, city, state, pincode };
  }

  if (want("location")) {
    // Builders find vendors by distance, so the shop's map location is required
    const latitude = toNumber(body.location?.latitude);
    const longitude = toNumber(body.location?.longitude);
    if (latitude === null || longitude === null) {
      return fail("location", "Set your shop's location on the map");
    }
    if (
      latitude < INDIA_BOUNDS.minLat || latitude > INDIA_BOUNDS.maxLat ||
      longitude < INDIA_BOUNDS.minLng || longitude > INDIA_BOUNDS.maxLng
    ) {
      return fail("location", "The shop's location must be in India. Please set it again on the map.");
    }
    out.location = { type: "Point", coordinates: [longitude, latitude] };
  }

  if (want("categories")) {
    const raw: unknown[] = Array.isArray(body.categories) ? body.categories : [];
    const unknown = raw.find((c) => !isCategory(c));
    if (unknown !== undefined) return fail("categories", `Unknown category: ${String(unknown)}`);
    out.categories = Array.from(new Set(raw.filter(isCategory)));
  }

  if (want("deliveryRadiusKm")) {
    const given = body.deliveryRadiusKm;
    if (given === undefined || given === null || given === "") {
      if (!partial) out.deliveryRadiusKm = DEFAULT_DELIVERY_RADIUS_KM;
    } else {
      const radius = toNumber(given);
      if (radius === null || radius < 1 || radius > 200) {
        return fail("deliveryRadiusKm", "Delivery radius must be between 1 and 200 km");
      }
      out.deliveryRadiusKm = Math.round(radius);
    }
  }

  // Order settings and payment details (plan step 13): only checked when sent
  const MAX_PAISE = 10_000_000_00; // ₹1 crore
  for (const key of ["minOrderValue", "deliveryCharge"] as const) {
    if (!has(body, key)) continue;
    const given = body[key];
    const paise = given === null || given === "" ? 0 : toNumber(given);
    if (paise === null || !Number.isInteger(paise) || paise < 0 || paise > MAX_PAISE) {
      return fail(key, key === "minOrderValue" ? "Minimum order must be an amount in rupees, 0 or more" : "Delivery charge must be an amount in rupees, 0 or more");
    }
    out[key] = paise;
  }

  if (has(body, "upiId")) {
    const upi = typeof body.upiId === "string" ? body.upiId.trim().toLowerCase() : "";
    if (!upi) out.upiId = null;
    else if (!/^[a-z0-9._-]{2,256}@[a-z][a-z0-9]{1,63}$/.test(upi)) return fail("upiId", "Enter a UPI ID like shopname@okhdfcbank");
    else out.upiId = upi;
  }

  if (has(body, "bank")) {
    const bank = body.bank && typeof body.bank === "object" ? body.bank : null;
    const name = cleanText(bank?.name, 80);
    const account = String(bank?.account ?? "").replace(/\s/g, "");
    const ifsc = String(bank?.ifsc ?? "").replace(/\s/g, "").toUpperCase();
    if (!name && !account && !ifsc) {
      out.bank = null;
    } else {
      if (!name) return fail("bank.name", "Enter the account holder or bank name");
      if (!/^\d{9,18}$/.test(account)) return fail("bank.account", "Account number must be 9 to 18 digits");
      if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) return fail("bank.ifsc", "Enter the 11-character IFSC, like HDFC0001234");
      out.bank = { name, account, ifsc };
    }
  }

  // GSTIN: optional at sign-up (plan D3) but must be valid if given. On an edit,
  // a new state is checked against the saved GSTIN and a new GSTIN against the
  // (possibly new) state.
  const state = out.address?.state ?? options.existing?.state;
  if (has(body, "gstin") && normalizeGstin(body.gstin)) {
    const check = checkGstin(body.gstin, state);
    if (!check.ok) return fail("gstin", check.reason);
    out.gstin = check.gstin;
  } else if (has(body, "gstin") && partial) {
    out.gstin = null; // cleared on an edit
  } else if (partial && out.address && options.existing?.gstin) {
    const check = checkGstin(options.existing.gstin, state);
    if (!check.ok) {
      return fail("address.state", `Your saved GSTIN doesn't match ${state}. Update the GSTIN too, or keep the old state.`);
    }
  }

  return { ok: true, value: out };
}
