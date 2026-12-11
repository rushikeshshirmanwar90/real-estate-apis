// Access and input checks for the super-admin vendor routes and the daily digest
// cron (Xsite-Vendor-Plan step 7). Real session checks; the service is replaced.

/* eslint-disable @typescript-eslint/no-explicit-any -- mocks */
const chain = (value: unknown) => ({ select: () => chain(value), lean: async () => value });
const VENDOR_LOGIN = "64b000000000000000000003";
const VENDOR_ID = "64b000000000000000000f01";

const listVendors = jest.fn(async (q: any) => ({ vendors: [], total: 0, page: q?.page ?? 1, limit: 50, counts: { setup: 0, active: 0, suspended: 0 } }));
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- same signature as the real service
const setVendorSuspension = jest.fn(async (id: string, action: string, reason?: string) => ({
  ok: true,
  vendor: { _id: id, status: action === "suspend" ? "suspended" : "active" },
  message: "done",
}));
const sendLiveVendorDigest = jest.fn(async (now: Date, day?: string | null) => ({ day: day ?? now.toISOString().slice(0, 10), count: 0, sent: false }));

jest.mock("@/lib/db", () => ({ __esModule: true, default: jest.fn(async () => undefined) }));
jest.mock("@/lib/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock("@/lib/models/Xsite/LoginUsers", () => ({
  LoginUser: {
    findById: (id: string) => chain(id === VENDOR_LOGIN ? { _id: VENDOR_LOGIN, email: "shop@v.com", userType: "vendor", tokenVersion: 0 } : null),
  },
}));
jest.mock("@/lib/services/vendorAdmin", () => ({
  listVendors: (q: any) => listVendors(q),
  setVendorSuspension: (id: string, action: string, reason?: string) => setVendorSuspension(id, action, reason),
  sendLiveVendorDigest: (now: Date, day?: string | null) => sendLiveVendorDigest(now, day),
}));

import { GET as listRoute } from "./route";
import { PATCH as patchRoute } from "./[id]/route";
import { GET as cronRoute } from "../../cron/vendor-live-digest/route";
import { signSuperAdminToken, signUserToken } from "@/lib/auth/session";

type Handler = (req: any, ctx?: any) => Promise<Response>;
const call = async (handler: Handler, url: string, opts: { token?: string; body?: unknown; id?: string } = {}) => {
  const req = new Request(url, {
    method: opts.body === undefined ? "GET" : "PATCH",
    headers: { "content-type": "application/json", ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}) },
    ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
  });
  const res = await handler(req, { params: Promise.resolve({ id: opts.id ?? VENDOR_ID }) });
  return { status: res.status, body: (await res.json()) as any };
};

const superToken = () => signSuperAdminToken("owner@xsite.tech");
const vendorToken = () => signUserToken({ _id: VENDOR_LOGIN, tokenVersion: 0 });

beforeEach(() => {
  process.env.JWT_SECRET = "test-jwt-secret";
  process.env.SUPER_ADMIN_EMAIL = "owner@xsite.tech";
  process.env.CRON_SECRET = "cron-secret";
  listVendors.mockClear();
  setVendorSuspension.mockClear();
  sendLiveVendorDigest.mockClear();
});

describe("GET /api/super-admin/vendors", () => {
  const url = "http://localhost/api/super-admin/vendors?status=suspended&city=Nanded&q=shree&page=2";

  it("lists vendors for the super-admin, passing the filters through", async () => {
    const { status } = await call(listRoute, url, { token: superToken() });
    expect(status).toBe(200);
    expect(listVendors).toHaveBeenCalledWith({ status: "suspended", city: "Nanded", q: "shree", page: 2, limit: 50 });
  });

  it("is closed to everyone else", async () => {
    expect((await call(listRoute, url)).status).toBe(401);
    expect((await call(listRoute, url, { token: vendorToken() })).status).toBe(403);
    expect((await call(listRoute, url, { token: signSuperAdminToken("someone@else.com") })).status).toBe(401);
    expect(listVendors).not.toHaveBeenCalled();
  });
});

describe("PATCH /api/super-admin/vendors/[id]", () => {
  const url = `http://localhost/api/super-admin/vendors/${VENDOR_ID}`;

  it("suspends with a reason", async () => {
    const { status, body } = await call(patchRoute, url, { token: superToken(), body: { action: "suspend", reason: "  Fake   listings " } });
    expect(status).toBe(200);
    expect(body.data.status).toBe("suspended");
    expect(setVendorSuspension).toHaveBeenCalledWith(VENDOR_ID, "suspend", "Fake listings");
  });

  it("reactivates without a reason", async () => {
    const { status } = await call(patchRoute, url, { token: superToken(), body: { action: "reactivate" } });
    expect(status).toBe(200);
    expect(setVendorSuspension).toHaveBeenCalledWith(VENDOR_ID, "reactivate", undefined);
  });

  it("needs a reason to suspend, a known action and a valid id", async () => {
    expect((await call(patchRoute, url, { token: superToken(), body: { action: "suspend" } })).status).toBe(400);
    expect((await call(patchRoute, url, { token: superToken(), body: { action: "delete" } })).status).toBe(400);
    expect((await call(patchRoute, url, { token: superToken(), body: { action: "reactivate" }, id: "nope" })).status).toBe(400);
    expect(setVendorSuspension).not.toHaveBeenCalled();
  });

  it("passes on the service's refusal (e.g. already suspended)", async () => {
    setVendorSuspension.mockResolvedValueOnce({ ok: false, status: 409, message: "This vendor is already suspended" } as any);
    const { status, body } = await call(patchRoute, url, { token: superToken(), body: { action: "suspend", reason: "again" } });
    expect(status).toBe(409);
    expect(body.message).toMatch(/already suspended/);
  });

  it("is closed to vendors and anonymous callers", async () => {
    expect((await call(patchRoute, url, { body: { action: "reactivate" } })).status).toBe(401);
    expect((await call(patchRoute, url, { token: vendorToken(), body: { action: "reactivate" } })).status).toBe(403);
    expect(setVendorSuspension).not.toHaveBeenCalled();
  });
});

describe("GET /api/cron/vendor-live-digest", () => {
  const url = "http://localhost/api/cron/vendor-live-digest";

  it("runs only with the cron secret", async () => {
    expect((await call(cronRoute, url)).status).toBe(401);
    expect((await call(cronRoute, url, { token: "wrong" })).status).toBe(401);
    expect((await call(cronRoute, url, { token: superToken() })).status).toBe(401);
    expect(sendLiveVendorDigest).not.toHaveBeenCalled();

    const { status } = await call(cronRoute, `${url}?day=2026-12-01`, { token: "cron-secret" });
    expect(status).toBe(200);
    expect(sendLiveVendorDigest).toHaveBeenCalledWith(expect.any(Date), "2026-12-01");
  });

  it("never runs when CRON_SECRET isn't configured", async () => {
    delete process.env.CRON_SECRET;
    expect((await call(cronRoute, url, { token: "undefined" })).status).toBe(401);
  });
});
