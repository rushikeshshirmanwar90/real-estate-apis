// Super-admin vendor tools (Xsite-Vendor-Plan step 7) with in-memory collections.
// The email templates are rendered for real; only sending is replaced.

/* eslint-disable @typescript-eslint/no-explicit-any -- in-memory Mongo mocks */
const vendors: Record<string, any> = {};
const loginUsers: Record<string, any> = {};
const sentMail: any[] = [];
let mailFails = false;
let lastFind: any = null;

const lean = (value: unknown) => ({ lean: async () => (value ? JSON.parse(JSON.stringify(value)) : value) });
const selectLean = (value: unknown) => ({ select: () => lean(value), lean: lean(value).lean });
const matches = (doc: any, query: any) =>
  Object.entries(query).every(([k, cond]: [string, any]) => {
    if (cond && typeof cond === "object" && "$ne" in cond) return doc[k] !== cond.$ne;
    return String(doc[k]) === String(cond);
  });

// Invites are claimed on go-live (step 14); tested in vendorLinks.test.ts
jest.mock("@/lib/services/vendorLinks", () => ({ claimInvitesForVendor: jest.fn(async () => 0) }));
jest.mock("@/lib/db", () => ({ __esModule: true, default: jest.fn(async () => undefined) }));
jest.mock("@/lib/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock("@/lib/utils/transaction-helper", () => ({
  withOptionalTransaction: (op: (s?: unknown) => Promise<unknown>) => op(undefined),
}));
// react-email's render() loads its renderer with a dynamic import, which Jest can't
// run without --experimental-vm-modules; render the same templates with React instead
jest.mock("@react-email/components", () => {
  const actual = jest.requireActual("@react-email/components");
  const { renderToStaticMarkup } = jest.requireActual("react-dom/server");
  return { ...actual, render: async (element: unknown) => renderToStaticMarkup(element) };
});
jest.mock("@/lib/transporter", () => ({
  transporter: {
    sendMail: jest.fn(async (mail: any) => {
      if (mailFails) throw new Error("smtp down");
      sentMail.push(mail);
    }),
  },
}));
const tryGoLive = jest.fn(async (id: string) => {
  const v = vendors[String(id)];
  if (v.status === "setup" && v.emailVerifiedAt && v.gstin) v.status = "active";
  return { status: v.status, wentLive: v.status === "active" };
});
jest.mock("@/lib/services/vendorService", () => ({ tryGoLive: (id: string) => tryGoLive(id) }));
jest.mock("@/lib/models/Xsite/LoginUsers", () => ({
  LoginUser: {
    updateOne: async ({ email }: any, update: any) => {
      const u = loginUsers[email];
      if (u) u.tokenVersion = (u.tokenVersion ?? 0) + (update.$inc?.tokenVersion ?? 0);
      return { modifiedCount: u ? 1 : 0 };
    },
  },
}));
jest.mock("@/lib/models/Xsite/Vendor", () => ({
  VENDOR_STATUSES: ["setup", "active", "suspended"],
  Vendor: {
    findById: (id: string) => selectLean(vendors[String(id)] ?? null),
    updateOne: async (query: any, update: any) => {
      const v = Object.values(vendors).find((x) => matches(x, query));
      if (!v) return { modifiedCount: 0 };
      Object.assign(v, update.$set ?? {});
      for (const key of Object.keys(update.$unset ?? {})) delete v[key];
      return { modifiedCount: 1 };
    },
    find: (filter: any) => {
      lastFind = { filter };
      const rows = Object.values(vendors).filter((v) => {
        if (filter.liveAt) return v.liveAt && new Date(v.liveAt) >= filter.liveAt.$gte && new Date(v.liveAt) < filter.liveAt.$lt;
        return !filter.status || v.status === filter.status;
      });
      const chain: any = {
        select: () => chain,
        sort: (s: any) => ((lastFind.sort = s), chain),
        skip: (n: number) => ((lastFind.skip = n), chain),
        limit: (n: number) => ((lastFind.limit = n), chain),
        lean: async () => JSON.parse(JSON.stringify(rows)),
      };
      return chain;
    },
    countDocuments: async () => Object.keys(vendors).length,
    aggregate: async () => {
      const counts: Record<string, number> = {};
      for (const v of Object.values(vendors)) counts[v.status] = (counts[v.status] ?? 0) + 1;
      return Object.entries(counts).map(([_id, n]) => ({ _id, n }));
    },
  },
}));

import { digestWindow, listVendors, sendLiveVendorDigest, setVendorSuspension, startOfIstDay } from "./vendorAdmin";

const ID = "64b000000000000000000f01";
const vendor = (over: Record<string, unknown> = {}) => ({
  _id: ID,
  shopName: "Shree Cement Traders",
  ownerName: "Ravi Patil",
  email: "shop@v.com",
  phone: "9876543210",
  address: { city: "Nanded", state: "Maharashtra" },
  status: "active",
  gstin: "27AAPFU0939F1ZV",
  emailVerifiedAt: "2026-12-01T10:00:00.000Z",
  liveAt: "2026-12-01T10:00:00.000Z",
  createdAt: "2026-12-01T09:00:00.000Z",
  reportCount: 0,
  ...over,
});

beforeEach(() => {
  for (const k of Object.keys(vendors)) delete vendors[k];
  loginUsers["shop@v.com"] = { email: "shop@v.com", tokenVersion: 0 };
  sentMail.length = 0;
  mailFails = false;
  tryGoLive.mockClear();
  process.env.SUPER_ADMIN_EMAIL = "owner@xsite.tech";
  process.env.SMTP_USER = "noreply@xsite.tech";
});

describe("setVendorSuspension: suspend", () => {
  it("suspends with the reason, signs the vendor out everywhere and emails them", async () => {
    vendors[ID] = vendor();
    const result = await setVendorSuspension(ID, "suspend", "Fake listings");

    expect(result).toMatchObject({ ok: true, vendor: { status: "suspended", suspendedReason: "Fake listings" } });
    expect(vendors[ID].status).toBe("suspended");
    expect(vendors[ID].suspendedAt).toBeDefined();
    expect(loginUsers["shop@v.com"].tokenVersion).toBe(1); // every old token now fails
    expect(sentMail).toHaveLength(1);
    expect(sentMail[0]).toMatchObject({ to: "shop@v.com", subject: expect.stringMatching(/suspended/) });
    expect(sentMail[0].html).toContain("Fake listings");
  });

  it("refuses to suspend twice", async () => {
    vendors[ID] = vendor({ status: "suspended" });
    await expect(setVendorSuspension(ID, "suspend", "again")).resolves.toMatchObject({ ok: false, status: 409 });
    expect(loginUsers["shop@v.com"].tokenVersion).toBe(0);
  });

  it("still suspends when the email can't be sent", async () => {
    vendors[ID] = vendor();
    mailFails = true;
    const result = await setVendorSuspension(ID, "suspend", "Fake listings");
    expect(result).toMatchObject({ ok: true, message: expect.stringMatching(/could not be sent/) });
    expect(vendors[ID].status).toBe("suspended");
  });

  it("answers 404 for an unknown vendor", async () => {
    await expect(setVendorSuspension(ID, "suspend", "x")).resolves.toMatchObject({ ok: false, status: 404 });
  });
});

describe("setVendorSuspension: reactivate", () => {
  it("goes straight back to live when the email and GSTIN are in order", async () => {
    vendors[ID] = vendor({ status: "suspended", suspendedAt: "2026-12-05T00:00:00Z", suspendedReason: "x" });
    const result = await setVendorSuspension(ID, "reactivate");

    expect(result).toMatchObject({ ok: true, vendor: { status: "active", suspendedReason: null } });
    expect(vendors[ID].suspendedAt).toBeUndefined();
    expect(tryGoLive).toHaveBeenCalledWith(ID);
    expect(sentMail[0]).toMatchObject({ to: "shop@v.com", subject: expect.stringMatching(/active on Xsite again/) });
    expect(sentMail[0].html).toContain("is live again");
  });

  it("returns to setup when the shop has no GSTIN", async () => {
    vendors[ID] = vendor({ status: "suspended", gstin: undefined, liveAt: undefined });
    const result = await setVendorSuspension(ID, "reactivate");
    expect(result).toMatchObject({ ok: true, vendor: { status: "setup" }, message: expect.stringMatching(/not live until/) });
    expect(sentMail[0].html).toContain("GSTIN");
  });

  it("refuses to reactivate a vendor that isn't suspended", async () => {
    vendors[ID] = vendor();
    await expect(setVendorSuspension(ID, "reactivate")).resolves.toMatchObject({ ok: false, status: 409 });
    expect(sentMail).toHaveLength(0);
  });
});

describe("India-day window for the daily digest", () => {
  it("finds the start of the India day", () => {
    // 2026-12-08 20:00 UTC is 2026-12-09 01:30 in India
    expect(startOfIstDay(new Date("2026-12-08T20:00:00Z")).toISOString()).toBe("2026-12-08T18:30:00.000Z");
    // 2026-12-08 10:00 UTC is 15:30 the same day in India
    expect(startOfIstDay(new Date("2026-12-08T10:00:00Z")).toISOString()).toBe("2026-12-07T18:30:00.000Z");
  });

  it("reports the whole previous India day when the cron runs at 00:05 India time", () => {
    const { start, end } = digestWindow(new Date("2026-12-08T18:35:00Z")); // 9 Dec 00:05 IST
    expect(start.toISOString()).toBe("2026-12-07T18:30:00.000Z"); // 8 Dec 00:00 IST
    expect(end.toISOString()).toBe("2026-12-08T18:30:00.000Z"); // 9 Dec 00:00 IST
  });

  it("can report a chosen day", () => {
    const { start, end } = digestWindow(new Date(), "2026-12-01");
    expect(start.toISOString()).toBe("2026-11-30T18:30:00.000Z");
    expect(end.toISOString()).toBe("2026-12-01T18:30:00.000Z");
  });
});

describe("sendLiveVendorDigest", () => {
  const cronAt = new Date("2026-12-08T18:35:00Z"); // reports 8 Dec (India)

  it("emails the super-admin the shops that went live that day", async () => {
    vendors.a = vendor({ _id: "a", shopName: "Live Yesterday", liveAt: "2026-12-08T05:00:00Z" });
    vendors.b = vendor({ _id: "b", shopName: "Live Earlier", liveAt: "2026-12-01T05:00:00Z" });
    const result = await sendLiveVendorDigest(cronAt);

    expect(result).toEqual({ day: expect.any(String), count: 1, sent: true });
    expect(sentMail).toHaveLength(1);
    expect(sentMail[0]).toMatchObject({ to: "owner@xsite.tech", subject: expect.stringMatching(/^1 new shop live/) });
    expect(sentMail[0].html).toContain("Live Yesterday");
    expect(sentMail[0].html).not.toContain("Live Earlier");
  });

  it("sends nothing on a day with no new shops", async () => {
    vendors.b = vendor({ _id: "b", liveAt: "2026-12-01T05:00:00Z" });
    await expect(sendLiveVendorDigest(cronAt)).resolves.toMatchObject({ count: 0, sent: false });
    expect(sentMail).toHaveLength(0);
  });

  it("doesn't send without SUPER_ADMIN_EMAIL", async () => {
    delete process.env.SUPER_ADMIN_EMAIL;
    vendors.a = vendor({ _id: "a", liveAt: "2026-12-08T05:00:00Z" });
    await expect(sendLiveVendorDigest(cronAt)).resolves.toMatchObject({ count: 1, sent: false });
    expect(sentMail).toHaveLength(0);
  });
});

describe("listVendors", () => {
  it("returns rows, status counts and most-reported first", async () => {
    vendors.a = vendor({ _id: "a", status: "active" });
    vendors.b = vendor({ _id: "b", status: "setup", gstin: undefined });
    vendors.c = vendor({ _id: "c", status: "suspended" });
    const result = await listVendors({});

    expect(result.counts).toEqual({ setup: 1, active: 1, suspended: 1 });
    expect(result.vendors).toHaveLength(3);
    expect(result.vendors[0]).toMatchObject({ city: "Nanded", orderCount: null });
    expect(lastFind.sort).toEqual({ reportCount: -1, createdAt: -1 });
  });

  it("filters by status, city and search text, escaping regex characters", async () => {
    await listVendors({ status: "suspended", city: "Nanded", q: "a.b(c" });
    expect(lastFind.filter.status).toBe("suspended");
    expect(lastFind.filter["address.city"]).toEqual({ $regex: "^Nanded$", $options: "i" });
    expect(lastFind.filter.$or[0].shopName).toEqual({ $regex: "a\\.b\\(c", $options: "i" });
  });

  it("ignores an unknown status and caps the page size", async () => {
    const result = await listVendors({ status: "deleted", page: 2, limit: 1000 });
    expect(lastFind.filter.status).toBeUndefined();
    expect(result.limit).toBe(100);
    expect(lastFind.skip).toBe(100);
  });
});
