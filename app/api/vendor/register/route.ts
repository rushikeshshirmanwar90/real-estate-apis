import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { LoginUser } from "@/lib/models/Xsite/LoginUsers";
import { Vendor } from "@/lib/models/Xsite/Vendor";
import { cleanText, fieldErrorResponse, parseVendorDetails, type VendorDetailsInput } from "@/lib/services/vendorInput";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";
import { clientIp, hitRateLimit } from "@/lib/utils/rateLimit";
import { withOptionalTransaction } from "@/lib/utils/transaction-helper";
import { isValidEmail } from "@/lib/utils/validation";

/**
 * POST /api/vendor/register  (Xsite-Vendor-Plan.md, step 3)
 *
 * No login: this is how a shop owner gets an account. Unlike other routes it
 * can't call getSession(); it is protected by rate limits instead, and it only
 * ever creates a new vendor (never reads or changes an existing account).
 *
 * Body:
 *   { shopName, ownerName, phone, email, gstin?,
 *     address: { line, city, state, pincode },
 *     location: { latitude, longitude },
 *     categories?: string[], deliveryRadiusKm?: number }
 *
 * Creates the Vendor (status "setup") and its LoginUser (userType "vendor", no
 * password) together. The app then uses the normal sign-up steps:
 * /api/auth/otp/send → /api/auth/otp/verify → /api/password. Setting the
 * password marks the email verified and takes the vendor live if the GSTIN is valid.
 *
 * A 400 or 409 also says which field is wrong: { success: false, message, field }.
 */

const IP_LIMIT = { max: 10, windowSec: 60 * 60 }; // sign-ups per IP per hour
const EMAIL_LIMIT = { max: 10, windowSec: 60 * 60 }; // attempts per email per hour (form mistakes count too)

type RegisterBody = VendorDetailsInput & { email?: unknown };

export async function POST(req: NextRequest) {
  try {
    const ipCheck = await hitRateLimit(`vendor-register:ip:${clientIp(req)}`, IP_LIMIT.max, IP_LIMIT.windowSec);
    if (!ipCheck.allowed) {
      return errorResponse(`Too many sign-ups from this network. Try again in ${Math.ceil(ipCheck.retryAfterSec / 60)} minutes.`, 429);
    }

    let body: RegisterBody;
    try {
      body = await req.json();
    } catch {
      return errorResponse("Invalid request body", 400);
    }
    if (!body || typeof body !== "object") return errorResponse("Invalid request body", 400);

    const email = cleanText(body.email, 254).toLowerCase();
    if (!email || !isValidEmail(email)) return fieldErrorResponse("email", "Enter a valid email address");

    const emailCheck = await hitRateLimit(`vendor-register:email:${email}`, EMAIL_LIMIT.max, EMAIL_LIMIT.windowSec);
    if (!emailCheck.allowed) {
      return errorResponse(`Too many attempts for this email. Try again in ${Math.ceil(emailCheck.retryAfterSec / 60)} minutes.`, 429);
    }

    // ---- Shop details (same rules as profile edits) -------------------------
    const parsed = parseVendorDetails(body);
    if (!parsed.ok) return fieldErrorResponse(parsed.field, parsed.message);
    const details = parsed.value;
    const gstin = details.gstin ?? undefined;

    // ---- Uniqueness ---------------------------------------------------------
    await connect();
    const [existingLogin, existingVendor, gstinOwner] = await Promise.all([
      LoginUser.exists({ email }),
      Vendor.exists({ email }),
      gstin ? Vendor.exists({ gstin }) : Promise.resolve(null),
    ]);
    if (existingLogin || existingVendor) {
      return fieldErrorResponse("email", "An account with this email already exists. Please sign in instead.", 409);
    }
    if (gstinOwner) {
      return fieldErrorResponse("gstin", "This GSTIN is already used by another shop on Xsite.", 409);
    }

    // ---- Create Vendor + LoginUser together ---------------------------------
    const vendorDoc = {
      ...details,
      gstin,
      email,
      status: "setup" as const,
    };
    if (!gstin) delete vendorDoc.gstin;

    const vendor = await withOptionalTransaction(async (session) => {
      const opts = session ? { session } : {};
      const [created] = await Vendor.create([vendorDoc], opts);
      try {
        await LoginUser.create([{ email, userType: "vendor" }], opts);
      } catch (error) {
        // Without a replica set there's no transaction to roll back: undo by hand
        if (!session) await Vendor.deleteOne({ _id: created._id });
        throw error;
      }
      return created;
    });

    logger.info("Vendor registered", { vendorId: String(vendor._id), email, hasGstin: !!gstin });

    return successResponse(
      {
        vendorId: String(vendor._id),
        email,
        status: vendor.status,
        // What the app does next: email OTP, then set a password
        next: "verify-email",
      },
      "Shop registered. Check your email for a verification code.",
      201
    );
  } catch (caught: unknown) {
    const error = (caught ?? {}) as {
      code?: number;
      name?: string;
      keyPattern?: Record<string, unknown>;
      keyValue?: Record<string, unknown>;
      errors?: Record<string, { message?: string }>;
    };
    // Two sign-ups racing for the same email or GSTIN: the unique index wins
    if (error.code === 11000) {
      const field = Object.keys(error.keyPattern ?? error.keyValue ?? {})[0];
      return field === "gstin"
        ? fieldErrorResponse("gstin", "This GSTIN is already used by another shop on Xsite.", 409)
        : fieldErrorResponse("email", "An account with this email already exists. Please sign in instead.", 409);
    }
    if (error.name === "ValidationError") {
      const first = Object.values(error.errors ?? {})[0];
      return errorResponse(first?.message || "Some shop details are not valid", 400);
    }
    logger.error("Vendor registration failed", { error: caught instanceof Error ? caught.message : String(caught) });
    return errorResponse("Could not register the shop. Please try again.", 500, caught);
  }
}
