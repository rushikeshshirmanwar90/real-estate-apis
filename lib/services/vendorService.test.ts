// tryGoLive and markVendorEmailVerified with an in-memory Vendor collection.

/* eslint-disable @typescript-eslint/no-explicit-any -- in-memory Mongo mock */
const vendors: Record<string, any> = {};

const lean = (value: unknown) => ({ lean: async () => value, select: () => ({ lean: async () => value }) });
const matches = (doc: any, query: any) =>
  Object.entries(query).every(([key, cond]: [string, any]) => {
    if (cond && typeof cond === "object" && "$exists" in cond) return (doc[key] !== undefined) === cond.$exists;
    return String(doc[key]) === String(cond);
  });

// Invites are claimed on go-live (step 14); tested in vendorLinks.test.ts
jest.mock("@/lib/services/vendorLinks", () => ({ claimInvitesForVendor: jest.fn(async () => 0) }));
jest.mock("@/lib/db", () => ({ __esModule: true, default: jest.fn(async () => undefined) }));
jest.mock("@/lib/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock("@/lib/models/Xsite/Vendor", () => ({
  Vendor: {
    findById: (id: string) => lean(vendors[String(id)] ? { ...vendors[String(id)] } : null),
    findOne: (query: any) => lean(Object.values(vendors).find((v) => matches(v, query)) ?? null),
    findOneAndUpdate: (query: any, update: any) => {
      const doc = Object.values(vendors).find((v) => matches(v, query));
      if (doc) Object.assign(doc, update.$set);
      return lean(doc ? { ...doc } : null);
    },
  },
}));

import { goLiveBlocker, markVendorEmailVerified, tryGoLive } from "./vendorService";

const ID = "64b0000000000000000000a1";
const VALID_GSTIN = "27AAPFU0939F1ZV"; // Maharashtra
const base = () => ({
  _id: ID,
  email: "shop@example.com",
  status: "setup",
  address: { state: "Maharashtra" },
});

beforeEach(() => {
  for (const key of Object.keys(vendors)) delete vendors[key];
});

describe("goLiveBlocker", () => {
  it("names what is still missing: only the email, as the GSTIN is optional", () => {
    expect(goLiveBlocker({ gstin: VALID_GSTIN, address: { state: "Maharashtra" } })).toBe("Verify your email");
    expect(goLiveBlocker({ emailVerifiedAt: new Date(), address: { state: "Maharashtra" } })).toBeNull();
    // a GSTIN that was saved must still be valid
    expect(goLiveBlocker({ emailVerifiedAt: new Date(), gstin: VALID_GSTIN, address: { state: "Karnataka" } })).toMatch(/another state/);
    expect(goLiveBlocker({ emailVerifiedAt: new Date(), gstin: VALID_GSTIN, address: { state: "Maharashtra" } })).toBeNull();
  });
});

describe("tryGoLive", () => {
  it("goes live with a verified email and a valid GSTIN", async () => {
    vendors[ID] = { ...base(), emailVerifiedAt: new Date(), gstin: VALID_GSTIN };
    await expect(tryGoLive(ID)).resolves.toEqual({ status: "active", wentLive: true });
    expect(vendors[ID].status).toBe("active");
    // Builders who invited this shop get it as a favourite (step 14)
    const { claimInvitesForVendor } = jest.requireMock("@/lib/services/vendorLinks");
    expect(claimInvitesForVendor).toHaveBeenCalledWith(expect.objectContaining({ email: vendors[ID].email }));
    expect(vendors[ID].liveAt).toBeInstanceOf(Date);
  });

  it("goes live without a GSTIN once the email is verified (logging in proves it)", async () => {
    vendors[ID] = { ...base(), emailVerifiedAt: new Date() };
    await expect(tryGoLive(ID)).resolves.toEqual({ status: "active", wentLive: true });
    expect(vendors[ID].liveAt).toBeInstanceOf(Date);
  });

  it("stays in setup until the email is verified", async () => {
    vendors[ID] = { ...base(), gstin: VALID_GSTIN };
    await expect(tryGoLive(ID)).resolves.toEqual({ status: "setup", wentLive: false });
  });

  it("stays in setup if the saved GSTIN doesn't match the shop's state", async () => {
    vendors[ID] = { ...base(), emailVerifiedAt: new Date(), gstin: "29AAGCB7383J1Z4" };
    await expect(tryGoLive(ID)).resolves.toEqual({ status: "setup", wentLive: false });
  });

  it("never reactivates a suspended vendor", async () => {
    vendors[ID] = { ...base(), status: "suspended", emailVerifiedAt: new Date(), gstin: VALID_GSTIN };
    await expect(tryGoLive(ID)).resolves.toEqual({ status: "suspended", wentLive: false });
    expect(vendors[ID].status).toBe("suspended");
  });

  it("does nothing for a vendor already live", async () => {
    const liveAt = new Date("2026-12-01");
    vendors[ID] = { ...base(), status: "active", liveAt, emailVerifiedAt: new Date(), gstin: VALID_GSTIN };
    await expect(tryGoLive(ID)).resolves.toEqual({ status: "active", wentLive: false });
    expect(vendors[ID].liveAt).toBe(liveAt);
  });

  it("keeps the first go-live date when a reactivated vendor goes live again", async () => {
    const firstLive = new Date("2026-11-01");
    vendors[ID] = { ...base(), emailVerifiedAt: new Date(), gstin: VALID_GSTIN, liveAt: firstLive };
    await expect(tryGoLive(ID)).resolves.toEqual({ status: "active", wentLive: true });
    expect(vendors[ID].liveAt).toBe(firstLive);
  });

  it("handles an unknown vendor", async () => {
    await expect(tryGoLive("64b0000000000000000000ff")).resolves.toEqual({ status: null, wentLive: false });
  });
});

describe("markVendorEmailVerified", () => {
  it("records the verification and goes live when the GSTIN is valid", async () => {
    vendors[ID] = { ...base(), gstin: VALID_GSTIN };
    await expect(markVendorEmailVerified("Shop@Example.com ")).resolves.toEqual({ status: "active", wentLive: true });
    expect(vendors[ID].emailVerifiedAt).toBeInstanceOf(Date);
  });

  it("records the verification and goes live without a GSTIN", async () => {
    vendors[ID] = base();
    await expect(markVendorEmailVerified("shop@example.com")).resolves.toEqual({ status: "active", wentLive: true });
    expect(vendors[ID].emailVerifiedAt).toBeInstanceOf(Date);
  });

  it("keeps the first verification date on a later password reset", async () => {
    const first = new Date("2026-12-01");
    vendors[ID] = { ...base(), emailVerifiedAt: first };
    await markVendorEmailVerified("shop@example.com");
    expect(vendors[ID].emailVerifiedAt).toBe(first);
  });
});
