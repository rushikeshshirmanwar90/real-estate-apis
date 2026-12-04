import { NextRequest } from "next/server";
import { Types } from "mongoose";
import connect from "@/lib/db";
import { Client } from "@/lib/models/super-admin/Client";
import { Admin } from "@/lib/models/users/Admin";
import { authErrorResponse } from "@/lib/auth/session";
import { getCompanyManagerSession } from "@/lib/auth/companyOwner";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { isValidEmail, sanitizeInput } from "@/lib/utils/validation";
import { safeRedisDelCache } from "@/lib/utils/redis-helpers";
import { logger } from "@/lib/utils/logger";

// Company profile for the owner portal (/portal).
//
// GET /api/company-profile
//   The signed-in owner/admin's company, or company: null when an admin's
//   clientId has no Client record yet (they create it with PUT).
//
// PUT /api/company-profile { name, phoneNumber, address, city, state, logo?, email? }
//   Updates the company. Only these fields can change here — email (the owner's
//   login) and license fields stay with the super-admin (PUT /api/clients).
//   `email` is accepted only when creating a missing company record.

// Never sent to the portal
const HIDDEN_FIELDS = "-password -staffs";

const LIMITS = { name: 120, address: 500, city: 80, state: 80 };

interface ProfileInput {
  name: string;
  phoneNumber: number;
  address: string;
  city: string;
  state: string;
  logo: string;
  email?: string;
}

const text = (value: unknown): string =>
  typeof value === "string" ? sanitizeInput(value).replace(/\s+/g, " ") : "";

const isHttpsUrl = (value: string): boolean => {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
};

/** Returns the cleaned input, or a message describing the first problem. */
const parseProfile = (
  body: any,
  creating: boolean
): { data: ProfileInput } | { error: string } => {
  const name = text(body?.name);
  const address = typeof body?.address === "string" ? sanitizeInput(body.address) : "";
  const city = text(body?.city);
  const state = text(body?.state);
  const logo = typeof body?.logo === "string" ? body.logo.trim() : "";
  const digits = String(body?.phoneNumber ?? "").replace(/[^0-9]/g, "");

  if (name.length < 2) return { error: "Company name is required" };
  if (name.length > LIMITS.name) return { error: `Company name must be at most ${LIMITS.name} characters` };
  // Stored as a Number (see Client model), so only the digits are kept
  if (digits.length < 7 || digits.length > 15) return { error: "Enter a valid phone number (7–15 digits)" };
  if (!address) return { error: "Address is required" };
  if (address.length > LIMITS.address) return { error: `Address must be at most ${LIMITS.address} characters` };
  if (!city) return { error: "City is required" };
  if (city.length > LIMITS.city) return { error: `City must be at most ${LIMITS.city} characters` };
  if (!state) return { error: "State is required" };
  if (state.length > LIMITS.state) return { error: `State must be at most ${LIMITS.state} characters` };
  if (logo && !isHttpsUrl(logo)) return { error: "Logo must be an uploaded image URL" };

  const data: ProfileInput = { name, phoneNumber: Number(digits), address, city, state, logo };

  if (creating) {
    const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
    if (!email || !isValidEmail(email)) return { error: "A valid company email is required" };
    data.email = email;
  }

  return { data };
};

const clearClientCache = (id: string, ...emails: (string | undefined)[]) =>
  safeRedisDelCache(
    "clients:all",
    `client:${id}`,
    ...emails.filter((e): e is string => !!e).map((e) => `client:email:${e}`)
  );

export const GET = async (req: NextRequest) => {
  let session;
  try {
    session = await getCompanyManagerSession(req);
  } catch (error) {
    return authErrorResponse(error);
  }

  try {
    await connect();
    const company = (await Client.findById(session.clientId).select(HIDDEN_FIELDS).lean()) as any;

    let name: string | null = company?.name ?? null;
    if (session.userType === "admin") {
      const admin = (await Admin.findOne({ email: session.email })
        .select("firstName lastName")
        .lean()) as any;
      if (admin) name = `${admin.firstName ?? ""} ${admin.lastName ?? ""}`.trim() || name;
    }

    return successResponse({
      clientId: session.clientId,
      company: company ?? null,
      account: {
        userId: session.userId ?? session.loginUserId,
        email: session.email,
        userType: session.userType,
        name,
        isOwner: session.userType !== "admin",
      },
    });
  } catch (error) {
    logger.error("GET /company-profile error", error);
    return errorResponse("Failed to load the company profile", 500);
  }
};

export const PUT = async (req: NextRequest) => {
  let session;
  try {
    session = await getCompanyManagerSession(req);
  } catch (error) {
    return authErrorResponse(error);
  }

  try {
    await connect();
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return errorResponse("Invalid request body", 400);
    }

    const existing = (await Client.findById(session.clientId).select("email logo").lean()) as any;
    // Owners are found by their Client record, so only an admin can be missing one
    const creating = !existing;
    if (creating && session.userType !== "admin") {
      return errorResponse("Company not found", 404);
    }

    const parsed = parseProfile(body, creating);
    if ("error" in parsed) {
      return errorResponse(parsed.error, 400);
    }
    const { data } = parsed;

    // An unchanged legacy logo (set by the super-admin) is kept as-is
    if (existing && data.logo === (existing.logo ?? "")) {
      delete (data as Partial<ProfileInput>).logo;
    }

    let company: any;
    if (creating) {
      if (!Types.ObjectId.isValid(session.clientId)) {
        return errorResponse("This account's company id is invalid. Please contact support.", 400);
      }
      if (await Client.exists({ email: data.email })) {
        return errorResponse("A company with this email already exists", 409);
      }
      const created = await new Client({ _id: new Types.ObjectId(session.clientId), ...data }).save();
      company = await Client.findById(created._id).select(HIDDEN_FIELDS).lean();
      logger.info("Company profile created from portal", { clientId: session.clientId, by: session.email });
    } else {
      company = await Client.findByIdAndUpdate(
        session.clientId,
        { $set: data },
        { new: true, runValidators: true }
      )
        .select(HIDDEN_FIELDS)
        .lean();
      logger.info("Company profile updated from portal", { clientId: session.clientId, by: session.email });
    }

    await clearClientCache(session.clientId, existing?.email, data.email);

    return successResponse(
      company,
      creating ? "Company profile created" : "Company profile saved",
      creating ? 201 : 200
    );
  } catch (error: any) {
    logger.error("PUT /company-profile error", error);
    if (error?.code === 11000) {
      const field = Object.keys(error.keyPattern ?? {})[0];
      const label = field === "phoneNumber" ? "phone number" : field ?? "value";
      return errorResponse(`Another company already uses this ${label}`, 409);
    }
    if (error?.name === "ValidationError" || error?.name === "CastError") {
      return errorResponse("Some fields are invalid. Please check and try again.", 400, error);
    }
    return errorResponse("Failed to save the company profile", 500);
  }
};
