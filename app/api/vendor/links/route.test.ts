// GET /api/vendor/links and PATCH /api/vendor/links/[id] (Xsite-Vendor-Plan.md
// step 14). getSession is replaced so each test picks its caller; links are real
// Mongoose documents (so the schema works out status) kept in a Map.

/* eslint-disable @typescript-eslint/no-explicit-any -- Mongo mocks */
jest.mock("@/lib/db", () => ({ __esModule: true, default: jest.fn(async () => undefined) }));
jest.mock("@/lib/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock("@/lib/auth/session", () => ({ ...jest.requireActual("@/lib/auth/session"), getSession: jest.fn() }));

import { NextRequest } from "next/server";
import { GET } from "./route";
import { PATCH } from "./[id]/route";
import { getSession } from "@/lib/auth/session";
import { Client } from "@/lib/models/super-admin/Client";
import { Vendor } from "@/lib/models/Xsite/Vendor";
import { VendorInvite } from "@/lib/models/Xsite/VendorInvite";
import { VendorLink } from "@/lib/models/Xsite/VendorLink";

const VENDOR = "64b000000000000000000f01";
const OTHER_VENDOR = "64b000000000000000000f02";
const CLIENT = "64b000000000000000000a01";
const OTHER_CLIENT = "64b000000000000000000a02";
const LINK = "64b000000000000000000c01";
const OTHER_LINK = "64b000000000000000000c02";

const vendorSession = { kind: "user", userType: "vendor", loginUserId: "l1", email: "shop@x.com", userId: VENDOR, role: "vendor", clientIds: [], vendorId: VENDOR, vendorStatus: "active" };
const ownerSession = { kind: "user", userType: "users", loginUserId: "l2", email: "owner@x.com", userId: CLIENT, role: null, clientIds: [CLIENT], vendorId: null };
const staffSession = { ...ownerSession, userType: "staff", loginUserId: "l3", role: "manager" };
const customerSession = { ...ownerSession, userType: "customer", clientIds: [] };
const as = (session: any) => (getSession as jest.Mock).mockResolvedValue(session);

const links = new Map<string, any>();
const invites: any[] = [];
const plain = (v: any) => JSON.parse(JSON.stringify(v));
const chain = (rows: any[]) => {
  const q: any = { select: () => q, sort: () => q, limit: () => q, lean: async () => plain(rows) };
  return q;
};

beforeEach(() => {
  jest.restoreAllMocks();
  links.clear();
  invites.length = 0;
  const add = (id: string, data: any) => links.set(id, new VendorLink({ _id: id, ...data }).toObject());
  add(LINK, { vendorId: VENDOR, clientId: CLIENT, orderCount: 3, totalValue: 4_500_000, lastOrderAt: new Date("2026-12-01"), isFavourite: true });
  add(OTHER_LINK, { vendorId: OTHER_VENDOR, clientId: OTHER_CLIENT });

  jest.spyOn(VendorLink, "find").mockImplementation(((filter: any) =>
    chain([...links.values()].filter((l) => Object.entries(filter).every(([k, v]) => String(l[k]) === String(v))))) as any);
  jest.spyOn(VendorLink, "findById").mockImplementation((async (id: string) =>
    links.has(String(id)) ? VendorLink.hydrate(links.get(String(id))) : null) as any);
  jest.spyOn(VendorLink.prototype, "save").mockImplementation(async function (this: any) {
    await this.validate();
    links.set(String(this._id), this.toObject());
    return this;
  });
  jest.spyOn(VendorInvite, "find").mockImplementation(((filter: any) =>
    chain(invites.filter((i) => String(i.clientId) === String(filter.clientId) && i.status === filter.status))) as any);
  jest.spyOn(Vendor, "find").mockReturnValue(
    chain([{ _id: VENDOR, shopName: "Sharma Traders", phone: "9876543210", address: { city: "Pune" }, categories: ["Cement"], status: "active", minOrderValue: 500_000 }])
  );
  jest.spyOn(Client as any, "find").mockReturnValue(chain([{ _id: CLIENT, name: "Om Builders", city: "Pune", phoneNumber: 9123456789 }]));
});

const get = (qs = "") => GET(new NextRequest(`http://localhost/api/vendor/links${qs}`));
const patch = (id: string, body: unknown) =>
  PATCH(new NextRequest(`http://localhost/api/vendor/links/${id}`, { method: "PATCH", body: JSON.stringify(body) }), {
    params: Promise.resolve({ id }),
  });

describe("GET /api/vendor/links", () => {
  it("gives a shop its customers, with order totals and its own credit settings", async () => {
    as(vendorSession);
    const res = await get();
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data.customers).toEqual([
      expect.objectContaining({ _id: LINK, clientId: CLIENT, name: "Om Builders", city: "Pune", phone: "9123456789", orderCount: 3, totalValue: 4_500_000, outstanding: 0, creditLimit: 0, blocked: false }),
    ]);
    // The builder's favourite is theirs, not the shop's business
    expect(data.customers[0]).not.toHaveProperty("isFavourite");
  });

  it("gives a builder their suppliers and open invites", async () => {
    as(ownerSession);
    invites.push({ _id: "i1", clientId: CLIENT, status: "sent", name: "Patil Steel", phone: "9000000001", sentBy: { sms: true }, sendCount: 1 });
    invites.push({ _id: "i2", clientId: CLIENT, status: "joined", name: "Joined Shop" });
    const res = await get(`?clientId=${CLIENT}`);
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data.suppliers).toEqual([
      expect.objectContaining({ _id: LINK, vendorId: VENDOR, shopName: "Sharma Traders", city: "Pune", takingOrders: true, isFavourite: true, blocked: false, minOrderValue: 500_000 }),
    ]);
    expect(data.suppliers[0]).not.toHaveProperty("creditLimit");
    expect(data.invites).toEqual([expect.objectContaining({ _id: "i1", name: "Patil Steel", sentBy: { sms: true, email: false } })]);
    expect(data.canManage).toBe(true);
  });

  it("lets staff read the list but not manage it", async () => {
    as(staffSession);
    const { data } = await (await get(`?clientId=${CLIENT}`)).json();
    expect(data.canManage).toBe(false);
  });

  it("refuses another company's list, customers and missing clientId", async () => {
    as(ownerSession);
    expect((await get(`?clientId=${OTHER_CLIENT}`)).status).toBe(403);
    expect((await get()).status).toBe(400);
    as(customerSession);
    expect((await get(`?clientId=${CLIENT}`)).status).toBe(403);
  });
});

describe("PATCH /api/vendor/links/[id] as a shop", () => {
  beforeEach(() => as(vendorSession));

  it("sets credit terms", async () => {
    const res = await patch(LINK, { creditLimit: 10_000_000, creditDays: 30 });
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual(expect.objectContaining({ creditLimit: 10_000_000, creditDays: 30 }));
    expect(links.get(LINK)).toEqual(expect.objectContaining({ creditLimit: 10_000_000, creditDays: 30 }));
  });

  it("needs both a limit and days for credit", async () => {
    let res = await patch(LINK, { creditLimit: 10_000_000 });
    expect(res.status).toBe(400);
    expect((await res.json()).field).toBe("creditDays");
    res = await patch(LINK, { creditDays: 15 });
    expect((await res.json()).field).toBe("creditLimit");
  });

  it("refuses bad credit values", async () => {
    expect((await (await patch(LINK, { creditLimit: 99.5, creditDays: 10 })).json()).field).toBe("creditLimit");
    expect((await (await patch(LINK, { creditLimit: 1000, creditDays: 181 })).json()).field).toBe("creditDays");
    expect((await (await patch(LINK, { creditLimit: "1000", creditDays: 10 })).json()).field).toBe("creditLimit");
  });

  it("blocks and unblocks a builder", async () => {
    let res = await patch(LINK, { blocked: true });
    expect((await res.json()).data.blocked).toBe(true);
    expect(links.get(LINK)).toEqual(expect.objectContaining({ blockedByVendor: true, status: "blocked" }));
    res = await patch(LINK, { blocked: false });
    expect(links.get(LINK)).toEqual(expect.objectContaining({ blockedByVendor: false, status: "active" }));
  });

  it("can't undo the builder's block or touch their favourite", async () => {
    links.set(LINK, { ...links.get(LINK), blockedByClient: true, status: "blocked" });
    await patch(LINK, { blocked: false });
    expect(links.get(LINK)).toEqual(expect.objectContaining({ blockedByClient: true, status: "blocked" }));
    expect((await patch(LINK, { isFavourite: false })).status).toBe(400);
  });

  it("can't see another shop's link", async () => {
    expect((await patch(OTHER_LINK, { blocked: true })).status).toBe(404);
    expect((await patch("not-an-id", { blocked: true })).status).toBe(404);
  });
});

describe("PATCH /api/vendor/links/[id] as a builder", () => {
  it("favourites, blocks and unblocks a shop", async () => {
    as(ownerSession);
    let res = await patch(LINK, { isFavourite: false });
    expect((await res.json()).data.isFavourite).toBe(false);

    res = await patch(LINK, { blocked: true });
    expect((await res.json()).data).toEqual(expect.objectContaining({ blocked: true, isFavourite: false }));
    expect(links.get(LINK)).toEqual(expect.objectContaining({ blockedByClient: true, status: "blocked" }));

    // A blocked shop can't be a favourite
    res = await patch(LINK, { isFavourite: true });
    expect(res.status).toBe(400);
    expect((await res.json()).field).toBe("isFavourite");

    res = await patch(LINK, { blocked: false, isFavourite: true });
    expect(links.get(LINK)).toEqual(expect.objectContaining({ blockedByClient: false, isFavourite: true, status: "active" }));
  });

  it("can't change credit, which is the shop's", async () => {
    as(ownerSession);
    expect((await patch(LINK, { creditLimit: 5 })).status).toBe(400);
    expect(links.get(LINK).creditLimit).toBe(0);
  });

  it("lets only the owner change suppliers", async () => {
    as(staffSession);
    expect((await patch(LINK, { isFavourite: false })).status).toBe(403);
    expect(links.get(LINK).isFavourite).toBe(true);
  });

  it("can't see another company's link", async () => {
    as(ownerSession);
    expect((await patch(OTHER_LINK, { blocked: true })).status).toBe(404);
  });
});
