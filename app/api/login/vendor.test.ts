// POST /api/login for vendor accounts (Xsite-Vendor-Plan step 4). No database is used.
import bcrypt from "bcrypt";

/* eslint-disable @typescript-eslint/no-explicit-any -- in-memory Mongo mocks */
const PASSWORD = "Shop@1234";
const HASH = bcrypt.hashSync(PASSWORD, 4);
const VENDOR_ID = "64b000000000000000000f01";

const loginUsers: Record<string, any> = {};
const vendors: Record<string, any> = {};
const chain = (value: unknown) => ({ select: () => chain(value), lean: async () => value });

// Same rule as the real tryGoLive: live once nothing blocks it (the GSTIN is optional)
const goLive = (v: any) => {
  const { goLiveBlocker } = jest.requireActual("@/lib/services/vendorService");
  if (v?.status === "setup" && !goLiveBlocker(v)) v.status = "active";
  return { status: v?.status ?? null, wentLive: v?.status === "active" };
};
const markVendorEmailVerified = jest.fn(async (email: string) => {
  const v = Object.values(vendors).find((x: any) => x.email === email);
  if (v) v.emailVerifiedAt = new Date();
  return goLive(v);
});
const tryGoLive = jest.fn(async (id: string) => goLive(vendors[String(id)]));

// Invites are claimed on go-live (step 14); tested in vendorLinks.test.ts
jest.mock("@/lib/services/vendorLinks", () => ({ claimInvitesForVendor: jest.fn(async () => 0) }));
jest.mock("@/lib/db", () => ({ __esModule: true, default: jest.fn(async () => undefined) }));
jest.mock("@/lib/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock("@/lib/models/Xsite/LoginUsers", () => ({
  LoginUser: { findOne: ({ email }: any) => chain(loginUsers[email] ?? null) },
}));
jest.mock("@/lib/models/Xsite/Vendor", () => ({
  Vendor: {
    findOne: ({ email }: any) => chain(Object.values(vendors).find((v: any) => v.email === email) ?? null),
    findById: (id: string) => chain(vendors[String(id)] ? { ...vendors[String(id)] } : null),
  },
}));
jest.mock("@/lib/services/vendorService", () => {
  const actual = jest.requireActual("@/lib/services/vendorService");
  return {
    goLiveBlocker: actual.goLiveBlocker,
    markVendorEmailVerified: (email: string) => markVendorEmailVerified(email),
    tryGoLive: (id: string) => tryGoLive(id),
  };
});

import { POST } from "./route";

const login = async (email: string, password = PASSWORD) => {
  const res = await POST(
    new Request("http://localhost/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password }),
    }) as unknown as Parameters<typeof POST>[0]
  );
  return { status: res.status, body: (await res.json()) as any };
};

let n = 0;
// Each test uses a fresh email: the route keeps failed-attempt counts in memory
const addVendor = (vendor: Record<string, unknown>) => {
  const email = `shop${++n}@example.com`;
  loginUsers[email] = { _id: `login${n}`, email, userType: "vendor", password: HASH, tokenVersion: 0 };
  vendors[VENDOR_ID] = {
    _id: VENDOR_ID,
    email,
    shopName: "Shree Cement Traders",
    ownerName: "Ravi Patil",
    phone: "9876543210",
    address: { state: "Maharashtra" },
    status: "setup",
    ...vendor,
  };
  return email;
};

// A wrong password starts the route's one-hour setTimeout that clears the failed
// attempt count; with real timers it would keep Jest from exiting. Only
// setTimeout/clearTimeout are faked, everything else stays real.
beforeAll(() => {
  jest.useFakeTimers({
    doNotFake: ["Date", "hrtime", "nextTick", "performance", "queueMicrotask", "requestAnimationFrame",
      "cancelAnimationFrame", "requestIdleCallback", "cancelIdleCallback", "setImmediate", "clearImmediate",
      "setInterval", "clearInterval"],
  });
});
afterAll(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
});

beforeEach(() => {
  process.env.JWT_SECRET = "test-jwt-secret";
  for (const k of Object.keys(vendors)) delete vendors[k];
  markVendorEmailVerified.mockClear();
  tryGoLive.mockClear();
});

describe("POST /api/login for a vendor", () => {
  it("logs in a live vendor with a token and shop details, and no company", async () => {
    const email = addVendor({ status: "active", emailVerifiedAt: new Date(), gstin: "27AAPFU0939F1ZV" });
    const { status, body } = await login(email);

    expect(status).toBe(200);
    expect(body.data.token).toEqual(expect.any(String));
    expect(body.data.user).toMatchObject({
      email,
      userType: "vendor",
      vendorId: VENDOR_ID,
      shopName: "Shree Cement Traders",
      ownerName: "Ravi Patil",
      phoneNumber: "9876543210",
      status: "active",
      goLiveBlocker: null,
      clientId: null,
    });
    expect(tryGoLive).not.toHaveBeenCalled(); // already live
  });

  it("takes a vendor in setup live at login, without a GSTIN", async () => {
    const email = addVendor({ emailVerifiedAt: new Date() });
    const { status, body } = await login(email);
    expect(status).toBe(200);
    expect(body.data.user).toMatchObject({ status: "active", goLiveBlocker: null });
    expect(tryGoLive).toHaveBeenCalledWith(VENDOR_ID);
  });

  it("keeps a shop in setup when the GSTIN it saved is wrong, and says so", async () => {
    const email = addVendor({ emailVerifiedAt: new Date(), gstin: "27AAPFU0939F1ZX" });
    const { body } = await login(email);
    expect(body.data.user.status).toBe("setup");
    expect(body.data.user.goLiveBlocker).toBeTruthy();
  });

  it("goes live at login if a valid GSTIN was saved but going live was missed", async () => {
    const email = addVendor({ emailVerifiedAt: new Date(), gstin: "27AAPFU0939F1ZV" });
    const { body } = await login(email);
    expect(body.data.user).toMatchObject({ status: "active", goLiveBlocker: null });
  });

  it("records a missed email verification (they could only set a password via OTP)", async () => {
    const email = addVendor({});
    const { status, body } = await login(email);
    expect(status).toBe(200);
    expect(markVendorEmailVerified).toHaveBeenCalledWith(email);
    expect(body.data.user).toMatchObject({ status: "active", goLiveBlocker: null });
  });

  it("refuses a suspended vendor and shows the reason", async () => {
    const email = addVendor({ status: "suspended", suspendedReason: "Repeated fake listings" });
    const { status, body } = await login(email);
    expect(status).toBe(403);
    expect(body.message).toMatch(/suspended: Repeated fake listings/);
    expect(body.data).toBeUndefined(); // no token
  });

  it("refuses a suspended vendor with no reason given", async () => {
    const email = addVendor({ status: "suspended" });
    const { status, body } = await login(email);
    expect(status).toBe(403);
    expect(body.message).toMatch(/has been suspended/);
  });

  it("checks the password before revealing anything about the shop", async () => {
    const email = addVendor({ status: "suspended", suspendedReason: "secret reason" });
    const { status, body } = await login(email, "Wrong@1234");
    expect(status).toBe(401);
    expect(body.message).not.toMatch(/secret reason/);
  });

  it("answers 404 when the vendor login has no shop record", async () => {
    const email = addVendor({});
    delete vendors[VENDOR_ID];
    const { status } = await login(email);
    expect(status).toBe(404);
  });
});
