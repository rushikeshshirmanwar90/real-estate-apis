// GSTIN checks for vendor sign-up and going live (Xsite-Vendor-Plan.md, step 3).
//
// A GSTIN is 15 characters: 2-digit state code, the holder's PAN (10), an entity
// number (1-9 or A-Z), a fixed "Z", and a check character.
// These checks prove the number is well formed and belongs to the shop's state.
// They do NOT prove it is registered and active; that needs the GST portal
// through a paid GSP/API provider (plan Phase 5).

export const GSTIN_PATTERN = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

const CHECK_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";

/**
 * States and union territories with their GST state codes. The app shows these
 * names in its state picker, so the shop's state always matches a key here.
 * Some places have two codes: registrations made before a merger or split keep
 * their old code (e.g. Daman and Diu 25, Ladakh registered under J&K as 01).
 */
export const GST_STATE_CODES: Record<string, string[]> = {
  "Andaman and Nicobar Islands": ["35"],
  "Andhra Pradesh": ["37", "28"],
  "Arunachal Pradesh": ["12"],
  Assam: ["18"],
  Bihar: ["10"],
  Chandigarh: ["04"],
  Chhattisgarh: ["22"],
  "Dadra and Nagar Haveli and Daman and Diu": ["26", "25"],
  Delhi: ["07"],
  Goa: ["30"],
  Gujarat: ["24"],
  Haryana: ["06"],
  "Himachal Pradesh": ["02"],
  "Jammu and Kashmir": ["01"],
  Jharkhand: ["20"],
  Karnataka: ["29"],
  Kerala: ["32"],
  Ladakh: ["38", "01"],
  Lakshadweep: ["31"],
  "Madhya Pradesh": ["23"],
  Maharashtra: ["27"],
  Manipur: ["14"],
  Meghalaya: ["17"],
  Mizoram: ["15"],
  Nagaland: ["13"],
  Odisha: ["21"],
  Puducherry: ["34"],
  Punjab: ["03"],
  Rajasthan: ["08"],
  Sikkim: ["11"],
  "Tamil Nadu": ["33"],
  Telangana: ["36"],
  Tripura: ["16"],
  "Uttar Pradesh": ["09"],
  Uttarakhand: ["05"],
  "West Bengal": ["19"],
};

export const INDIAN_STATES = Object.keys(GST_STATE_CODES);

/** Finds the state's name as listed above, ignoring case and extra spaces. */
export const normalizeState = (state: unknown): string | null => {
  if (typeof state !== "string") return null;
  const wanted = state.trim().replace(/\s+/g, " ").toLowerCase();
  return INDIAN_STATES.find((s) => s.toLowerCase() === wanted) ?? null;
};

export const normalizeGstin = (gstin: unknown): string =>
  typeof gstin === "string" ? gstin.replace(/\s+/g, "").toUpperCase() : "";

/** The check character for the first 14 characters of a GSTIN. */
export const gstinCheckChar = (first14: string): string => {
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const value = CHECK_CHARS.indexOf(first14[i]);
    const product = value * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(product / 36) + (product % 36);
  }
  return CHECK_CHARS[(36 - (sum % 36)) % 36];
};

export type GstinCheck = { ok: true; gstin: string } | { ok: false; reason: string };

/**
 * Checks a GSTIN for a shop in `state`. Returns the cleaned-up GSTIN, or a
 * reason that can be shown to the vendor.
 */
export const checkGstin = (rawGstin: unknown, state: unknown): GstinCheck => {
  const gstin = normalizeGstin(rawGstin);
  if (!gstin) return { ok: false, reason: "GSTIN is required" };
  if (gstin.length !== 15) return { ok: false, reason: "GSTIN must be 15 characters" };
  if (!GSTIN_PATTERN.test(gstin)) {
    return { ok: false, reason: "That doesn't look like a GSTIN. Please check it against your GST certificate." };
  }
  if (gstinCheckChar(gstin.slice(0, 14)) !== gstin[14]) {
    return { ok: false, reason: "This GSTIN has a typing mistake (its last character doesn't match). Please check it." };
  }

  const stateName = normalizeState(state);
  if (!stateName) return { ok: false, reason: "Choose your shop's state first" };
  if (!GST_STATE_CODES[stateName].includes(gstin.slice(0, 2))) {
    return {
      ok: false,
      reason: `This GSTIN is registered in another state. A ${stateName} GSTIN starts with ${GST_STATE_CODES[stateName][0]}.`,
    };
  }

  return { ok: true, gstin };
};
