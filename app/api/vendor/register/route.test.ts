// POST /api/vendor/register with in-memory Vendor and LoginUser collections.

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose rows for the in-memory mock
type Row = Record<string, any>;
const vendorRows: Row[] = [];
const loginRows: Row[] = [];
let loginCreateError: unknown = null;
let transactionSessions: unknown[] = [];
let replicaSet = true; // false = standalone MongoDB: no transaction

const matches = (row: Row, query: Row) => Object.entries(query).every(([k, v]) => row[k] === v);

jest.mock("@/lib/db", () => ({ __esModule: true, default: jest.fn(async () => undefined) }));
jest.mock("@/lib/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock("@/lib/redis", () => ({ client: null, safeRedisOperation: async (_op: unknown, fallback: unknown) => fallback }));
jest.mock("@/lib/utils/transaction-helper", () => ({
  withOptionalTransaction: async (op: (session?: unknown) => Promise<unknown>) => {
    if (!replicaSet) return op(undefined);
    const session = { id: "tx" };
    transactionSessions.push(session);
    return op(session);
  },
}));
jest.mock("@/lib/models/Xsite/Vendor", () => ({
  DEFAULT_DELIVERY_RADIUS_KM: 15,
  Vendor: {
    exists: async (q: Row) => (vendorRows.some((r) => matches(r, q)) ? { _id: "x" } : null),
    create: async ([doc]: Row[], opts: Row) => {
      const row = { _id: `v${vendorRows.length + 1}`, ...doc, _session: opts.session };
      vendorRows.push(row);
      return [row];
    },
    deleteOne: async ({ _id }: Row) => {
      const i = vendorRows.findIndex((r) => r._id === _id);
      if (i >= 0) vendorRows.splice(i, 1);
    },
  },
}));
jest.mock("@/lib/models/Xsite/LoginUsers", () => ({
  LoginUser: {
    exists: async (q: Row) => (loginRows.some((r) => matches(r, q)) ? { _id: "x" } : null),
    create: async ([doc]: Row[], opts: Row) => {
      if (loginCreateError) throw loginCreateError;
      loginRows.push({ ...doc, _session: opts.session });
      return [doc];
    },
  },
}));

import { POST } from "./route";
import { resetMemoryRateLimits } from "@/lib/utils/rateLimit";

const VALID_GSTIN = "27AAPFU0939F1ZV"; // Maharashtra

const form = (overrides: Row = {}) => ({
  shopName: "Shree Cement Traders",
  ownerName: "Ravi Patil",
  phone: "+91 98765 43210",
  email: "Ravi@ShreeTraders.in",
  address: { line: "Plot 12, MIDC", city: "Nanded", state: "maharashtra", pincode: "431603" },
  location: { latitude: 19.15, longitude: 77.3 },
  categories: ["Cement", "Steel"],
  ...overrides,
});

let ipCounter = 0;
const post = async (body: unknown, ip = `203.0.113.${++ipCounter % 250}`) => {
  const res = await POST(
    new Request("http://localhost/api/vendor/register", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": ip },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }) as unknown as Parameters<typeof POST>[0]
  );
  return { status: res.status, body: await res.json() };
};

beforeEach(() => {
  vendorRows.length = 0;
  loginRows.length = 0;
  loginCreateError = null;
  transactionSessions = [];
  replicaSet = true;
  resetMemoryRateLimits();
});

describe("POST /api/vendor/register", () => {
  it("creates the Vendor (setup) and a password-less vendor LoginUser in one transaction", async () => {
    const { status, body } = await post(form());

    expect(status).toBe(201);
    expect(body.data).toMatchObject({ email: "ravi@shreetraders.in", status: "setup", next: "verify-email" });

    expect(vendorRows).toHaveLength(1);
    expect(vendorRows[0]).toMatchObject({
      email: "ravi@shreetraders.in",
      phone: "9876543210", // +91 and spaces removed
      status: "setup",
      deliveryRadiusKm: 15,
      address: { state: "Maharashtra", pincode: "431603" },
      location: { type: "Point", coordinates: [77.3, 19.15] }, // [lng, lat]
      categories: ["Cement", "Steel"],
    });
    expect(loginRows).toEqual([{ email: "ravi@shreetraders.in", userType: "vendor", _session: transactionSessions[0] }]);
    expect(loginRows[0]).not.toHaveProperty("password");
    expect(vendorRows[0]._session).toBe(transactionSessions[0]); // same transaction
  });

  it("stays in setup even with a valid GSTIN until the email is verified", async () => {
    const { status } = await post(form({ gstin: "27aapfu0939f1zv" }));
    expect(status).toBe(201);
    expect(vendorRows[0]).toMatchObject({ gstin: VALID_GSTIN, status: "setup" });
  });

  it("refuses an email that already has an account", async () => {
    loginRows.push({ email: "ravi@shreetraders.in", userType: "staff" });
    const { status, body } = await post(form());
    expect(status).toBe(409);
    expect(body.message).toMatch(/already exists/);
    expect(vendorRows).toHaveLength(0);
  });

  it("refuses a second registration with the same email", async () => {
    expect((await post(form())).status).toBe(201);
    expect((await post(form({ shopName: "Another Shop" }))).status).toBe(409);
    expect(vendorRows).toHaveLength(1);
  });

  it("refuses a GSTIN already used by another vendor", async () => {
    await post(form({ gstin: VALID_GSTIN }));
    const { status, body } = await post(form({ email: "other@shop.in", gstin: VALID_GSTIN }));
    expect(status).toBe(409);
    expect(body.message).toMatch(/GSTIN is already used/);
  });

  it.each([
    ["a bad GSTIN format", { gstin: "27AAPFU0939F1XV" }, /GSTIN/],
    ["a GSTIN typo", { gstin: "27AAPFU0939F1ZW" }, /typing mistake/],
    ["a GSTIN from another state", { gstin: "29AAGCB7383J1Z4" }, /another state/],
    ["a short phone number", { phone: "98765" }, /10-digit phone/],
    ["a bad email", { email: "not-an-email" }, /valid email/],
    ["no shop name", { shopName: " " }, /shop name/],
    ["an unknown state", { address: { line: "x", city: "y", state: "Atlantis", pincode: "431603" } }, /state/],
    ["a bad pin code", { address: { line: "x", city: "y", state: "Maharashtra", pincode: "031603" } }, /pin code/],
    ["no map location", { location: undefined }, /location on the map/],
    ["a location outside India", { location: { latitude: 51.5, longitude: -0.12 } }, /in India/],
    ["swapped latitude and longitude", { location: { latitude: 77.3, longitude: 19.15 } }, /in India/],
    ["an unknown category", { categories: ["Cement", "Groceries"] }, /Unknown category/],
    ["a delivery radius out of range", { deliveryRadiusKm: 500 }, /radius/],
  ])("refuses %s", async (_label, overrides, message) => {
    const { status, body } = await post(form(overrides));
    expect(status).toBe(400);
    expect(body.message).toMatch(message);
    expect(vendorRows).toHaveLength(0);
    expect(loginRows).toHaveLength(0);
  });

  it("says which field is wrong, so the app can show the error under it", async () => {
    expect((await post(form({ gstin: "27AAPFU0939F1ZW" }))).body.field).toBe("gstin");
    expect((await post(form({ phone: "1" }))).body.field).toBe("phone");
    expect((await post(form({ email: "x" }))).body.field).toBe("email");
    expect((await post(form({ location: undefined }))).body.field).toBe("location");
    expect(
      (await post(form({ address: { line: "x", city: "y", state: "Maharashtra", pincode: "1" } }))).body.field
    ).toBe("address.pincode");
    loginRows.push({ email: "taken@shop.in", userType: "staff" });
    expect((await post(form({ email: "taken@shop.in" }))).body).toMatchObject({ field: "email" });
  });

  it("refuses a body that isn't JSON", async () => {
    expect((await post("not json")).status).toBe(400);
  });

  it("without a replica set, removes the Vendor by hand if the LoginUser can't be created", async () => {
    replicaSet = false;
    loginCreateError = new Error("write failed");
    const { status } = await post(form());
    expect(status).toBe(500);
    expect(vendorRows).toHaveLength(0);
    expect(loginRows).toHaveLength(0);
  });

  it("with a transaction, leaves the rollback to the database", async () => {
    loginCreateError = new Error("write failed");
    expect((await post(form())).status).toBe(500);
    expect(transactionSessions).toHaveLength(1); // the error propagated out of the transaction
  });

  it("answers 409 when a parallel sign-up wins the unique index", async () => {
    loginCreateError = Object.assign(new Error("dup"), { code: 11000, keyPattern: { email: 1 } });
    const { status } = await post(form());
    expect(status).toBe(409);
  });

  it("rate-limits sign-ups from one network", async () => {
    const ip = "198.51.100.9";
    for (let i = 0; i < 10; i++) {
      expect((await post(form({ email: `shop${i}@example.com` }), ip)).status).toBe(201);
    }
    const { status, body } = await post(form({ email: "shop99@example.com" }), ip);
    expect(status).toBe(429);
    expect(body.message).toMatch(/Too many sign-ups/);
  });

  it("rate-limits repeated attempts for one email", async () => {
    for (let i = 0; i < 10; i++) await post(form({ phone: "123" })); // invalid, but still counted
    const { status, body } = await post(form());
    expect(status).toBe(429);
    expect(body.message).toMatch(/Too many attempts for this email/);
  });
});
