import { checkGstin, GST_STATE_CODES, gstinCheckChar, INDIAN_STATES, normalizeState } from "./gstin";

// 27AAPFU0939F1ZV and 29AAGCB7383J1Z4 are widely published sample GSTINs
const MAHARASHTRA_GSTIN = "27AAPFU0939F1ZV";
const KARNATAKA_GSTIN = "29AAGCB7383J1Z4";

describe("gstinCheckChar", () => {
  it("matches the check character of real GSTINs", () => {
    expect(gstinCheckChar(MAHARASHTRA_GSTIN.slice(0, 14))).toBe("V");
    expect(gstinCheckChar(KARNATAKA_GSTIN.slice(0, 14))).toBe("4");
  });
});

describe("checkGstin", () => {
  it("accepts a valid GSTIN for the shop's state", () => {
    expect(checkGstin(MAHARASHTRA_GSTIN, "Maharashtra")).toEqual({ ok: true, gstin: MAHARASHTRA_GSTIN });
    expect(checkGstin(KARNATAKA_GSTIN, "Karnataka")).toEqual({ ok: true, gstin: KARNATAKA_GSTIN });
  });

  it("cleans up spaces and lower case", () => {
    expect(checkGstin(" 27aapfu0939f1zv ", "maharashtra")).toEqual({ ok: true, gstin: MAHARASHTRA_GSTIN });
  });

  it("rejects a missing or wrong-length GSTIN", () => {
    expect(checkGstin("", "Maharashtra")).toMatchObject({ ok: false, reason: "GSTIN is required" });
    expect(checkGstin(undefined, "Maharashtra")).toMatchObject({ ok: false });
    expect(checkGstin("27AAPFU0939F1Z", "Maharashtra")).toMatchObject({ ok: false, reason: "GSTIN must be 15 characters" });
  });

  it("rejects the wrong format", () => {
    // 14th character must be Z; PAN part must be 5 letters, 4 digits, 1 letter
    expect(checkGstin("27AAPFU0939F1XV", "Maharashtra").ok).toBe(false);
    expect(checkGstin("27AAPF10939F1ZV", "Maharashtra").ok).toBe(false);
    expect(checkGstin("2AAAPFU0939F1ZV", "Maharashtra").ok).toBe(false);
  });

  it("rejects a typo caught by the check character", () => {
    const result = checkGstin("27AAPFU0939F1ZW", "Maharashtra");
    expect(result).toMatchObject({ ok: false });
    expect((result as { reason: string }).reason).toMatch(/typing mistake/);
  });

  it("rejects a GSTIN from another state", () => {
    const result = checkGstin(KARNATAKA_GSTIN, "Maharashtra");
    expect(result).toMatchObject({ ok: false });
    expect((result as { reason: string }).reason).toMatch(/another state.*starts with 27/);
  });

  it("needs a known state", () => {
    expect(checkGstin(MAHARASHTRA_GSTIN, "Atlantis")).toMatchObject({ ok: false, reason: "Choose your shop's state first" });
    expect(checkGstin(MAHARASHTRA_GSTIN, undefined)).toMatchObject({ ok: false });
  });

  it("accepts the older code of merged or split territories", () => {
    const damanOld = "25AAPFU0939F1Z" + gstinCheckChar("25AAPFU0939F1Z");
    expect(checkGstin(damanOld, "Dadra and Nagar Haveli and Daman and Diu").ok).toBe(true);
  });
});

describe("state list", () => {
  it("covers all 28 states and 8 union territories, each with a 2-digit code", () => {
    expect(INDIAN_STATES).toHaveLength(36);
    for (const codes of Object.values(GST_STATE_CODES)) {
      expect(codes.length).toBeGreaterThan(0);
      for (const code of codes) expect(code).toMatch(/^\d{2}$/);
    }
  });

  it("finds a state by name regardless of case and spacing", () => {
    expect(normalizeState("  tamil   NADU ")).toBe("Tamil Nadu");
    expect(normalizeState("Bombay")).toBeNull();
    expect(normalizeState(42)).toBeNull();
  });
});
