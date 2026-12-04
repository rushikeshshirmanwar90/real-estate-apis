// Browser-side helpers for the owner portal (/portal).
// The portal is served by this same app, so every call is same-origin.

const TOKEN_KEY = "xsite_portal_token";

export const getToken = (): string | null => {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
};

export const setToken = (token: string) => {
  try {
    localStorage.setItem(TOKEN_KEY, token);
  } catch {
    /* storage unavailable (private mode) — the session lasts until reload */
  }
};

export const clearToken = () => {
  try {
    localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* ignore */
  }
};

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

/** Calls an API route and returns the parsed JSON body. Throws ApiError on failure. */
export const apiRequest = async <T = any>(
  path: string,
  { method = "GET", body, auth = true }: { method?: string; body?: unknown; auth?: boolean } = {}
): Promise<T> => {
  const headers: Record<string, string> = {};
  if (auth) {
    const token = getToken();
    if (token) headers.Authorization = `Bearer ${token}`;
  }

  let payload: BodyInit | undefined;
  if (body instanceof FormData) {
    payload = body;
  } else if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }

  let res: Response;
  try {
    res = await fetch(path, { method, headers, body: payload, cache: "no-store" });
  } catch {
    throw new ApiError("Can't reach the server. Check your connection and try again.", 0);
  }

  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ApiError(json?.message || "Something went wrong. Please try again.", res.status);
  }
  return json as T;
};

export const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : "Something went wrong. Please try again.";

// ---------------------------------------------------------------------------
// Types and calls
// ---------------------------------------------------------------------------

export interface Company {
  _id: string;
  name: string;
  email: string;
  phoneNumber: number;
  address: string;
  city: string;
  state: string;
  logo?: string;
  license?: number;
  isLicenseActive?: boolean;
  licenseExpiryDate?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface PortalAccount {
  userId: string;
  email: string;
  userType: string;
  name: string | null;
  isOwner: boolean;
}

export interface CompanyProfile {
  clientId: string;
  company: Company | null;
  account: PortalAccount;
}

export interface CompanyInput {
  name: string;
  phoneNumber: string;
  address: string;
  city: string;
  state: string;
  logo: string;
  email?: string;
}

export const fetchCompanyProfile = async (): Promise<CompanyProfile> =>
  (await apiRequest<{ data: CompanyProfile }>("/api/company-profile")).data;

export const saveCompanyProfile = async (input: CompanyInput): Promise<Company> =>
  (await apiRequest<{ data: Company }>("/api/company-profile", { method: "PUT", body: input })).data;

/** Uploads an image (not yet attached to anything) and returns its URL. */
export const uploadPortalImage = async (file: File, kind: "logo" | "project"): Promise<string> => {
  const form = new FormData();
  form.append("file", file);
  form.append("kind", kind);
  return (await apiRequest<{ data: { url: string } }>("/api/portal/upload", {
    method: "POST",
    body: form,
  })).data.url;
};

export const uploadCompanyLogo = (file: File) => uploadPortalImage(file, "logo");

/** Account types allowed into the portal (mirrors COMPANY_MANAGER_TYPES on the server) */
export const PORTAL_USER_TYPES = ["clients", "users", "admin"];

export const PASSWORD_RULES: { label: string; test: (p: string) => boolean }[] = [
  { label: "At least 8 characters", test: (p) => p.length >= 8 },
  { label: "One uppercase letter", test: (p) => /[A-Z]/.test(p) },
  { label: "One lowercase letter", test: (p) => /[a-z]/.test(p) },
  { label: "One number", test: (p) => /\d/.test(p) },
  { label: "One special character (@ $ ! % * ? &)", test: (p) => /[@$!%*?&]/.test(p) },
  { label: "No other symbols or spaces", test: (p) => /^[A-Za-z\d@$!%*?&]*$/.test(p) },
];

// Same rule as isStrongPassword in lib/utils/validation.ts
export const isStrongPassword = (p: string) => PASSWORD_RULES.every((r) => r.test(p));

/** Profile fields shown in the completion checklist */
export const profileChecklist = (company: Company | null) => [
  { key: "logo", label: "Company logo", done: !!company?.logo },
  { key: "name", label: "Company name", done: !!company?.name },
  { key: "phoneNumber", label: "Phone number", done: !!company?.phoneNumber },
  { key: "address", label: "Street address", done: !!company?.address },
  { key: "city", label: "City", done: !!company?.city },
  { key: "state", label: "State", done: !!company?.state },
];

export type LicenseStatus =
  | { kind: "lifetime" }
  | { kind: "active"; expiresAt: Date | null; daysLeft: number }
  | { kind: "expired"; expiresAt: Date | null }
  | { kind: "none" };

// `license` is the number of days left (-1 = lifetime); the daily cron
// (api/cron/license-update) decrements it and keeps licenseExpiryDate in step.
export const licenseStatus = (company: Company | null): LicenseStatus => {
  if (!company) return { kind: "none" };
  if (company.license === -1) return { kind: "lifetime" };
  const expiresAt = company.licenseExpiryDate ? new Date(company.licenseExpiryDate) : null;
  const daysLeft = company.license ?? 0;
  if (company.isLicenseActive && daysLeft > 0) return { kind: "active", expiresAt, daysLeft };
  if (company.isLicenseActive === false || expiresAt) return { kind: "expired", expiresAt };
  return { kind: "none" };
};

export const initials = (name?: string | null) =>
  (name || "?")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join("");
