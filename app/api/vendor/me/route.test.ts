// GET / PATCH /api/vendor/me with the real session checks and the real tryGoLive.
// Only the database is replaced, by in-memory Vendor and LoginUser collections.

/* eslint-disable @typescript-eslint/no-explicit-any -- in-memory Mongo mocks */
const vendors: Record<string, any> = {};
const loginUsers: Record<string, any> = {};

const q = (value: unknown) => {
  const result = { select: () => result, lean: async () => (value ? JSON.parse(JSON.stringify(value)) : value) };
  return result;
};
const find = (query: any) =>
  Object.values(vendors).find((v: any) =>
    Object.entries(query).every(([k, cond]: [string, any]) => {
      if (cond && typeof cond === "object" && "$ne" in cond) return String(v[k]) !== String(cond.$ne);
      return String(v[k]) === String(cond);
    })
  );

jest.mock("@/lib/db", () => ({ __esModule: true, default: jest.fn(async () => undefined) }));
// Invited-supplier linking has its own tests (lib/services/vendorLinks.test.ts)
jest.mock("@/lib/services/vendorLinks", () => ({ joinInvitesForVendor: jest.fn(async () => 0) }));
jest.mock("@/lib/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock("@/lib/models/Xsite/LoginUsers", () => ({
  LoginUser: { findById: (id: string) => q(loginUsers[id] ?? null) },
}));
jest.mock("@/lib/models/users/Staff", () => ({
  Staff: { findOne: () => q({ _id: "64b000000000000000000d01", role: "site-engineer", clients: [{ clientId: "64b000000000000000000a01" }] }) },
}));
jest.mock("@/lib/models/Xsite/Vendor", () => ({
  DEFAULT_DELIVERY_RADIUS_KM: 15,
  Vendor: {
    findOne: (query: any) => q(find(query) ?? null),
    findById: (id: string) => q(vendors[String(id)] ?? null),
    exists: async (query: any) => (find(query) ? { _id: "x" } : null),
    updateOne: async ({ _id }: any, update: any) => {
      const v = vendors[String(_id)];
      Object.assign(v, update.$set ?? {});
      for (const key of Object.keys(update.$unset ?? {})) delete v[key];
    },
    findOneAndUpdate: (query: any, update: any) => {
      const v = find(query);
      if (v) Object.assign(v, update.$set);
      return q(v ?? null);
    },
  },
}));

import { GET, PATCH } from "./route";
import { signUserToken } from "@/lib/auth/session";
import { VendorProduct } from "@/lib/models/Xsite/VendorProduct";
import { StockMovement } from "@/lib/models/Xsite/StockMovement";
import { installVendorMemory } from "@/test-utils/vendorMemory";

const memory = installVendorMemory(VendorProduct, StockMovement);

const VENDOR_ID = "64b000000000000000000f01";
const OTHER_VENDOR_ID = "64b000000000000000000f02";
const VENDOR_LOGIN = "64b000000000000000000003";
const STAFF_LOGIN = "64b000000000000000000001";
const MH_GSTIN = "27AAPFU0939F1ZV"; // Maharashtra
const KA_GSTIN = "29AAGCB7383J1Z4"; // Karnataka

const token = (loginId: string) => signUserToken({ _id: loginId, tokenVersion: 0 });

const call = async (handler: typeof GET | typeof PATCH, body?: unknown, loginId = VENDOR_LOGIN) => {
  const res = await handler(
    new Request("http://localhost/api/vendor/me", {
      method: body === undefined ? "GET" : "PATCH",
      headers: { authorization: `Bearer ${token(loginId)}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }) as unknown as Parameters<typeof GET>[0]
  );
  return { status: res.status, body: (await res.json()) as any };
};

beforeEach(() => {
  process.env.JWT_SECRET = "test-jwt-secret";
  memory.reset();
  for (const k of Object.keys(vendors)) delete vendors[k];
  loginUsers[VENDOR_LOGIN] = { _id: VENDOR_LOGIN, email: "shop@v.com", userType: "vendor", tokenVersion: 0 };
  loginUsers[STAFF_LOGIN] = { _id: STAFF_LOGIN, email: "staff@a.com", userType: "staff", tokenVersion: 0 };
  vendors[VENDOR_ID] = {
    _id: VENDOR_ID,
    email: "shop@v.com",
    shopName: "Shree Cement Traders",
    ownerName: "Ravi Patil",
    phone: "9876543210",
    address: { line: "Plot 12", city: "Nanded", state: "Maharashtra", pincode: "431603" },
    location: { type: "Point", coordinates: [77.3, 19.15] },
    categories: ["Cement"],
    deliveryRadiusKm: 15,
    status: "setup",
    emailVerifiedAt: new Date().toISOString(),
    bank: { account: "1234567890" },
  };
});

describe("GET /api/vendor/me", () => {
  it("returns the signed-in vendor's shop with what is still needed to go live", async () => {
    const { status, body } = await call(GET);
    expect(status).toBe(200);
    expect(body.data).toMatchObject({
      _id: VENDOR_ID,
      vendorId: VENDOR_ID,
      userType: "vendor",
      email: "shop@v.com",
      shopName: "Shree Cement Traders",
      phoneNumber: "9876543210",
      location: { latitude: 19.15, longitude: 77.3 },
      status: "setup",
      goLiveBlocker: "Add your GSTIN to go live",
      clientId: null,
    });
  });

  it("is refused to everyone who isn't a vendor", async () => {
    expect((await call(GET, undefined, STAFF_LOGIN)).status).toBe(403);
  });

  it("adds Home counts: products, low and out of stock, and what needs stock first (step 13)", async () => {
    const product = (id: string, name: string, qtyOnHand: number, reorderLevel: number, extra: Record<string, unknown> = {}) =>
      memory.products.set(id, {
        _id: id,
        vendorId: VENDOR_ID,
        masterSku: `SKU-${id}`,
        name,
        category: "Cement",
        unit: "bags",
        qtyOnHand,
        qtyReserved: 0,
        reorderLevel,
        status: qtyOnHand <= 0 ? "out" : qtyOnHand <= reorderLevel ? "low" : "available",
        isActive: true,
        ...extra,
      });
    product("64b0000000000000000000a1", "UltraTech OPC 53", 200, 20);
    product("64b0000000000000000000a2", "ACC PPC", 10, 20);
    product("64b0000000000000000000a3", "Birla White", 0, 5);
    product("64b0000000000000000000a4", "Ambuja PPC", 0, 5, { isActive: false });
    product("64b0000000000000000000a5", "Other shop cement", 0, 5, { vendorId: OTHER_VENDOR_ID });

    const { body } = await call(GET);
    expect(body.data.summary).toEqual({
      products: 3,
      lowStock: 1,
      outOfStock: 1,
      needStock: [
        expect.objectContaining({ name: "ACC PPC", status: "low", qtyOnHand: 10, unit: "bags" }),
        expect.objectContaining({ name: "Birla White", status: "out", qtyOnHand: 0 }),
      ],
      ordersEnabled: false,
      newOrders: 0,
      toDispatch: 0,
      salesThisMonth: 0,
    });
  });

  it("is refused to a suspended vendor", async () => {
    vendors[VENDOR_ID].status = "suspended";
    expect((await call(GET)).status).toBe(403);
  });
});

describe("PATCH /api/vendor/me", () => {
  it("adding a valid GSTIN takes a verified vendor live at once (plan D2/D3)", async () => {
    const { status, body } = await call(PATCH, { gstin: "27aapfu0939f1zv" });
    expect(status).toBe(200);
    expect(body.data).toMatchObject({ gstin: MH_GSTIN, status: "active", goLiveBlocker: null, wentLive: true });
    expect(body.message).toMatch(/now live/);
    expect(vendors[VENDOR_ID].liveAt).toBeTruthy();
  });

  it("saves a GSTIN but stays in setup until the email is verified", async () => {
    delete vendors[VENDOR_ID].emailVerifiedAt;
    const { body } = await call(PATCH, { gstin: MH_GSTIN });
    expect(body.data).toMatchObject({ gstin: MH_GSTIN, status: "setup", wentLive: false, goLiveBlocker: "Verify your email" });
  });

  it("refuses a GSTIN from another state, saying which field is wrong", async () => {
    const { status, body } = await call(PATCH, { gstin: KA_GSTIN });
    expect(status).toBe(400);
    expect(body).toMatchObject({ field: "gstin", message: expect.stringMatching(/another state/) });
    expect(vendors[VENDOR_ID].gstin).toBeUndefined();
  });

  it("refuses a GSTIN another shop already uses", async () => {
    vendors[OTHER_VENDOR_ID] = { _id: OTHER_VENDOR_ID, email: "other@v.com", gstin: MH_GSTIN, status: "active" };
    const { status, body } = await call(PATCH, { gstin: MH_GSTIN });
    expect(status).toBe(409);
    expect(body.field).toBe("gstin");
  });

  it("checks a new state against the saved GSTIN", async () => {
    vendors[VENDOR_ID].gstin = MH_GSTIN;
    const { status, body } = await call(PATCH, {
      address: { line: "MG Road", city: "Bengaluru", state: "Karnataka", pincode: "560001" },
    });
    expect(status).toBe(400);
    expect(body.field).toBe("address.state");

    // Changing both together is fine
    const both = await call(PATCH, {
      gstin: KA_GSTIN,
      address: { line: "MG Road", city: "Bengaluru", state: "Karnataka", pincode: "560001" },
    });
    expect(both.status).toBe(200);
    expect(both.body.data).toMatchObject({ gstin: KA_GSTIN, address: { state: "Karnataka" } });
  });

  it("won't remove the GSTIN of a live shop", async () => {
    Object.assign(vendors[VENDOR_ID], { gstin: MH_GSTIN, status: "active" });
    const { status, body } = await call(PATCH, { gstin: "" });
    expect(status).toBe(400);
    expect(body.field).toBe("gstin");
    expect(vendors[VENDOR_ID].gstin).toBe(MH_GSTIN);
  });

  it("lets a shop in setup remove a GSTIN it added", async () => {
    delete vendors[VENDOR_ID].emailVerifiedAt; // so adding it doesn't go live
    vendors[VENDOR_ID].gstin = MH_GSTIN;
    const { status } = await call(PATCH, { gstin: "" });
    expect(status).toBe(200);
    expect(vendors[VENDOR_ID].gstin).toBeUndefined();
  });

  it("updates only the fields sent", async () => {
    const { status, body } = await call(PATCH, { shopName: "Shree Steel & Cement", deliveryRadiusKm: 25 });
    expect(status).toBe(200);
    expect(body.data).toMatchObject({ shopName: "Shree Steel & Cement", deliveryRadiusKm: 25, ownerName: "Ravi Patil" });
    expect(body.data.address.city).toBe("Nanded");
  });

  it("won't change the email", async () => {
    const { status, body } = await call(PATCH, { email: "new@v.com" });
    expect(status).toBe(400);
    expect(body.field).toBe("email");
    expect(vendors[VENDOR_ID].email).toBe("shop@v.com");
  });

  it("refuses an empty change and bad values", async () => {
    expect((await call(PATCH, {})).status).toBe(400);
    expect((await call(PATCH, { phone: "123" })).body.field).toBe("phone");
    expect((await call(PATCH, { location: { latitude: 51.5, longitude: -0.1 } })).body.field).toBe("location");
    expect((await call(PATCH, { categories: ["Groceries"] })).body.field).toBe("categories");
  });

  it("never touches a suspended shop or other accounts", async () => {
    vendors[VENDOR_ID].status = "suspended";
    expect((await call(PATCH, { gstin: MH_GSTIN })).status).toBe(403);
    expect(vendors[VENDOR_ID].gstin).toBeUndefined();
    expect((await call(PATCH, { shopName: "X shop" }, STAFF_LOGIN)).status).toBe(403);
  });

  it("never sends the bank account number back, only its last 4 digits", async () => {
    const { body } = await call(PATCH, { shopName: "Shree Traders" });
    expect(body.data.bank).toEqual({ name: null, ifsc: null, accountLast4: "7890" });
    expect(JSON.stringify(body)).not.toContain("1234567890");
  });

  it("saves minimum order, delivery charge, UPI ID and bank details (step 13)", async () => {
    const { status, body } = await call(PATCH, {
      minOrderValue: 500000,
      deliveryCharge: 30000,
      upiId: " Shree.Traders@OKHDFCBANK ",
      bank: { name: "Shree Cement Traders", account: "5010 0123 4567 89", ifsc: "hdfc0001234" },
    });
    expect(status).toBe(200);
    expect(body.data).toMatchObject({
      minOrderValue: 500000,
      deliveryCharge: 30000,
      upiId: "shree.traders@okhdfcbank",
      bank: { name: "Shree Cement Traders", ifsc: "HDFC0001234", accountLast4: "6789" },
    });
    expect(vendors[VENDOR_ID].bank.account).toBe("50100123456789");
    expect(body.data.summary).toMatchObject({ products: 0, ordersEnabled: false });
  });

  it("keeps the saved account number when only the name or IFSC changes", async () => {
    const { status } = await call(PATCH, { bank: { name: "Ravi Patil", ifsc: "SBIN0004321" } });
    expect(status).toBe(200);
    expect(vendors[VENDOR_ID].bank).toEqual({ name: "Ravi Patil", account: "1234567890", ifsc: "SBIN0004321" });
  });

  it("removes the UPI ID or bank details when cleared", async () => {
    vendors[VENDOR_ID].upiId = "shop@ybl";
    const { status, body } = await call(PATCH, { upiId: "", bank: null });
    expect(status).toBe(200);
    expect(vendors[VENDOR_ID].upiId).toBeUndefined();
    expect(vendors[VENDOR_ID].bank).toBeUndefined();
    expect(body.data).toMatchObject({ upiId: null, bank: null });
  });

  it("says which payment or delivery field is wrong", async () => {
    const field = async (body: unknown) => (await call(PATCH, body)).body.field;
    expect(await field({ minOrderValue: -100 })).toBe("minOrderValue");
    expect(await field({ minOrderValue: 100.5 })).toBe("minOrderValue");
    expect(await field({ deliveryCharge: 200_000_000 })).toBe("deliveryCharge");
    expect(await field({ upiId: "not a upi" })).toBe("upiId");
    expect(await field({ bank: { name: "R", account: "123", ifsc: "HDFC0001234" } })).toBe("bank.name");
    expect(await field({ bank: { name: "Ravi", account: "12ab", ifsc: "HDFC0001234" } })).toBe("bank.account");
    expect(await field({ bank: { name: "Ravi", account: "1234567890", ifsc: "HDFC1234" } })).toBe("bank.ifsc");
    expect(vendors[VENDOR_ID].minOrderValue).toBeUndefined();
  });
});
