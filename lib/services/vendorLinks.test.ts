/* eslint-disable @typescript-eslint/no-explicit-any -- in-memory Mongo mocks */
// Saved suppliers and customer relationships (plan step 14): the builder and
// vendor routes with the real session checks, and the helpers later steps use.
// Every collection is in memory (lib/testing/memoryMongo).

const mockLogins: Record<string, any> = {};
const mockAdmins: Record<string, any> = {};
const mockStaff: Record<string, any> = {};

jest.mock("@/lib/db", () => ({ __esModule: true, default: jest.fn(async () => undefined) }));
jest.mock("@/lib/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock("@/lib/transporter", () => ({ transporter: { sendMail: jest.fn(async () => ({})) } }));
jest.mock("@react-email/components", () => ({
  ...jest.requireActual("@react-email/components"),
  render: jest.fn(async () => "<html>invite</html>"),
}));
jest.mock("@/lib/models/Xsite/LoginUsers", () => {
  const q = (v: unknown) => {
    const r: any = { select: () => r, lean: async () => (v ? JSON.parse(JSON.stringify(v)) : null) };
    return r;
  };
  return { LoginUser: { findById: (id: string) => q(mockLogins[id] ?? null) } };
});
jest.mock("@/lib/models/users/Admin", () => {
  const q = (v: unknown) => {
    const r: any = { select: () => r, lean: async () => v ?? null };
    return r;
  };
  return { Admin: { findOne: ({ email }: any) => q(Object.values(mockAdmins).find((a: any) => a.email === email)) } };
});
jest.mock("@/lib/models/users/Staff", () => {
  const q = (v: unknown) => {
    const r: any = { select: () => r, lean: async () => v ?? null };
    return r;
  };
  return { Staff: { findOne: ({ email }: any) => q(Object.values(mockStaff).find((s: any) => s.email === email)) } };
});
jest.mock("@/lib/models/Xsite/Vendor", () => {
  const { memoryCollection } = jest.requireActual("@/lib/testing/memoryMongo");
  return { Vendor: memoryCollection() };
});
jest.mock("@/lib/models/super-admin/Client", () => {
  const { memoryCollection } = jest.requireActual("@/lib/testing/memoryMongo");
  return { Client: memoryCollection() };
});
jest.mock("@/lib/models/Xsite/VendorLink", () => {
  const actual = jest.requireActual("@/lib/models/Xsite/VendorLink");
  const { memoryCollection } = jest.requireActual("@/lib/testing/memoryMongo");
  const toDoc = (d: any) => JSON.parse(JSON.stringify(new actual.VendorLink(d).toObject()));
  return { VendorLink: memoryCollection({ defaults: toDoc, uniqueBy: (d: any) => `${d.vendorId}|${d.clientId}` }) };
});
jest.mock("@/lib/models/Xsite/VendorInvite", () => {
  const actual = jest.requireActual("@/lib/models/Xsite/VendorInvite");
  const { memoryCollection } = jest.requireActual("@/lib/testing/memoryMongo");
  const toDoc = (d: any) => {
    const doc = new actual.VendorInvite(d);
    const err = doc.validateSync();
    if (err) throw err;
    return JSON.parse(JSON.stringify(doc.toObject()));
  };
  return { VendorInvite: memoryCollection({ defaults: toDoc }) };
});

import { NextRequest } from "next/server";
import { signUserToken } from "@/lib/auth/session";
import { Client } from "@/lib/models/super-admin/Client";
import { Vendor } from "@/lib/models/Xsite/Vendor";
import { VendorInvite } from "@/lib/models/Xsite/VendorInvite";
import { VendorLink } from "@/lib/models/Xsite/VendorLink";
import { transporter } from "@/lib/transporter";
import { resetMemoryRateLimits } from "@/lib/utils/rateLimit";
import * as suppliers from "@/app/api/suppliers/route";
import * as supplier from "@/app/api/suppliers/[vendorId]/route";
import * as invite from "@/app/api/suppliers/invite/route";
import * as inviteOne from "@/app/api/suppliers/invite/[id]/route";
import * as customers from "@/app/api/vendor/links/route";
import * as customer from "@/app/api/vendor/links/[id]/route";
import { blockBetween, blockedVendorIds, claimInvitesForVendor, linkForOrder, recordReceivedOrder } from "./vendorLinks";

const vendors = Vendor as any;
const clients = Client as any;
const links = VendorLink as any;
const invites = VendorInvite as any;

const COMPANY = "64b000000000000000000a01";
const OTHER_COMPANY = "64b000000000000000000a02";
const SHOP = "64b000000000000000000f01";
const SHOP_2 = "64b000000000000000000f02";
const SETUP_SHOP = "64b000000000000000000f03";

const ADMIN = "64b000000000000000000001";
const STAFF = "64b000000000000000000002";
const SHOP_LOGIN = "64b000000000000000000003";
const OTHER_ADMIN = "64b000000000000000000004";

const req = (method: string, path: string, login: string, body?: unknown) =>
  new NextRequest(`http://localhost${path}`, {
    method,
    headers: {
      authorization: `Bearer ${signUserToken({ _id: login, tokenVersion: 0 })}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const json = async (res: Response) => ({ status: res.status, body: (await res.json()) as any });
const ctx = <K extends string>(key: K, value: string) => ({ params: Promise.resolve({ [key]: value } as Record<K, string>) });

const listSuppliers = async (login = ADMIN, clientId = COMPANY) =>
  json(await suppliers.GET(req("GET", `/api/suppliers?clientId=${clientId}`, login)));
const setPref = async (vendorId: string, body: Record<string, unknown>, login = ADMIN) =>
  json(await supplier.PATCH(req("PATCH", `/api/suppliers/${vendorId}`, login, { clientId: COMPANY, ...body }), ctx("vendorId", vendorId)));
const sendInvite = async (body: Record<string, unknown>, login = ADMIN) =>
  json(await invite.POST(req("POST", "/api/suppliers/invite", login, { clientId: COMPANY, ...body })));
const listCustomers = async (qs = "") => json(await customers.GET(req("GET", `/api/vendor/links${qs}`, SHOP_LOGIN)));

beforeEach(() => {
  process.env.JWT_SECRET = "test-jwt-secret";
  for (const c of [vendors, clients, links, invites]) c.reset();
  resetMemoryRateLimits();
  (transporter.sendMail as jest.Mock).mockClear();

  mockLogins[ADMIN] = { _id: ADMIN, email: "admin@build.in", userType: "admin", tokenVersion: 0 };
  mockLogins[STAFF] = { _id: STAFF, email: "site@build.in", userType: "staff", tokenVersion: 0 };
  mockLogins[SHOP_LOGIN] = { _id: SHOP_LOGIN, email: "shop@v.in", userType: "vendor", tokenVersion: 0 };
  mockLogins[OTHER_ADMIN] = { _id: OTHER_ADMIN, email: "admin@other.in", userType: "admin", tokenVersion: 0 };
  mockAdmins.a = { _id: "64b000000000000000000a11", email: "admin@build.in", clientId: COMPANY };
  mockAdmins.b = { _id: "64b000000000000000000a12", email: "admin@other.in", clientId: OTHER_COMPANY };
  mockStaff.s = { _id: "64b000000000000000000d01", email: "site@build.in", role: "site-engineer", clients: [{ clientId: COMPANY }] };

  clients.insert({ _id: COMPANY, name: "Patil Constructions", phoneNumber: "9000000001", city: "Nanded" });
  clients.insert({ _id: OTHER_COMPANY, name: "Other Builders", phoneNumber: "9000000002", city: "Pune" });
  vendors.insert({ _id: SHOP, email: "shop@v.in", phone: "9876543210", shopName: "Shree Cement Traders", ownerName: "Ravi", status: "active", address: { city: "Nanded" }, categories: ["Cement"] });
  vendors.insert({ _id: SHOP_2, email: "steel@v.in", phone: "9876500000", shopName: "Steel House", ownerName: "Amit", status: "active", address: { city: "Nanded" } });
  vendors.insert({ _id: SETUP_SHOP, email: "new@v.in", phone: "9811111111", shopName: "New Shop", ownerName: "Sita", status: "setup", address: { city: "Nanded" } });
});

describe("builder: favourites and blocking", () => {
  it("favourites a live shop and lists it first", async () => {
    await linkForOrder(SHOP_2, COMPANY, new Date());
    const fav = await setPref(SHOP, { isFavourite: true });
    expect(fav.status).toBe(200);
    expect(fav.body.data).toEqual({ vendorId: SHOP, isFavourite: true, blocked: false });

    const { body } = await listSuppliers();
    expect(body.data.suppliers.map((s: any) => [s.shopName, s.isFavourite])).toEqual([
      ["Shree Cement Traders", true],
      ["Steel House", false],
    ]);
  });

  it("won't favourite a shop that isn't live, but can block any shop", async () => {
    expect((await setPref(SETUP_SHOP, { isFavourite: true })).status).toBe(409);
    expect((await setPref(SETUP_SHOP, { blocked: true })).status).toBe(200);
  });

  it("blocking removes a favourite and shows in the block helpers", async () => {
    await setPref(SHOP, { isFavourite: true });
    const blocked = await setPref(SHOP, { blocked: true });
    expect(blocked.body.data).toEqual({ vendorId: SHOP, isFavourite: false, blocked: true });
    expect(await blockedVendorIds(COMPANY)).toEqual([SHOP]);
    expect(await blockBetween(SHOP, COMPANY)).toBe("client");
    expect(await blockedVendorIds(OTHER_COMPANY)).toEqual([]);

    await setPref(SHOP, { blocked: false });
    expect(await blockBetween(SHOP, COMPANY)).toBeNull();
  });

  it("lets staff read the list but not change it", async () => {
    await setPref(SHOP, { isFavourite: true });
    expect((await listSuppliers(STAFF)).status).toBe(200);
    expect((await setPref(SHOP_2, { isFavourite: true }, STAFF)).status).toBe(403);
    expect((await sendInvite({ name: "Gupta", phone: "9822222222" }, STAFF)).status).toBe(403);
  });

  it("keeps companies and vendors out of each other's lists", async () => {
    expect((await listSuppliers(OTHER_ADMIN, COMPANY)).status).toBe(403);
    expect((await listSuppliers(SHOP_LOGIN, COMPANY)).status).toBe(403);
    expect((await setPref(SHOP, { isFavourite: true }, OTHER_ADMIN)).status).toBe(403);
  });

  it("checks its input", async () => {
    expect((await setPref(SHOP, { isFavourite: "yes" })).status).toBe(400);
    expect((await setPref(SHOP, {})).status).toBe(400);
    expect((await setPref("not-an-id", { isFavourite: true })).status).toBe(404);
    expect((await setPref("64b000000000000000000fff", { isFavourite: true })).status).toBe(404);
  });
});

describe("builder: inviting a supplier", () => {
  it("emails the invite and gives a message to share", async () => {
    const { status, body } = await sendInvite({ name: "Gupta Hardware", email: "Gupta@Hardware.in", phone: "098222 22222" });
    expect(status).toBe(201);
    expect(body.data).toMatchObject({ kind: "invited", emailSent: true });
    expect(body.data.shareText).toContain("Patil Constructions");
    expect(body.data.shareText).toContain("Register as Vendor");
    expect(transporter.sendMail).toHaveBeenCalledWith(expect.objectContaining({ to: "gupta@hardware.in" }));
    expect(invites.docs[0]).toMatchObject({ phone: "9822222222", email: "gupta@hardware.in", status: "pending" });

    const list = await listSuppliers();
    expect(list.body.data.invites).toEqual([expect.objectContaining({ name: "Gupta Hardware", phone: "9822222222" })]);
  });

  it("doesn't invite the same supplier twice", async () => {
    await sendInvite({ name: "Gupta", phone: "9822222222" });
    const again = await sendInvite({ name: "Gupta", phone: "9822222222" });
    expect(again.body.data.kind).toBe("already_invited");
    expect(invites.docs).toHaveLength(1);
  });

  it("favourites a shop that is already live instead of inviting it", async () => {
    const { body } = await sendInvite({ name: "Ravi", phone: "9876543210" });
    expect(body.data).toMatchObject({ kind: "linked", shopName: "Shree Cement Traders" });
    expect(invites.docs).toHaveLength(0);
    expect(links.docs[0]).toMatchObject({ isFavourite: true });
  });

  it("names the wrong field", async () => {
    expect((await sendInvite({ name: "G", phone: "9822222222" })).body.field).toBe("name");
    expect((await sendInvite({ name: "Gupta", phone: "12345" })).body.field).toBe("phone");
    expect((await sendInvite({ name: "Gupta", email: "nope" })).body.field).toBe("email");
    expect((await sendInvite({ name: "Gupta" })).body.field).toBe("phone");
  });

  it("can cancel a pending invite", async () => {
    const { body } = await sendInvite({ name: "Gupta", phone: "9822222222" });
    const res = await inviteOne.DELETE(req("DELETE", `/api/suppliers/invite/${body.data.inviteId}?clientId=${COMPANY}`, ADMIN), ctx("id", body.data.inviteId));
    expect(res.status).toBe(200);
    expect(invites.docs[0].status).toBe("cancelled");
    expect((await listSuppliers()).body.data.invites).toEqual([]);
  });

  it("limits invites per day", async () => {
    for (let i = 0; i < 30; i++) await sendInvite({ name: `Shop ${i}`, phone: `98${String(10000000 + i)}` });
    expect((await sendInvite({ name: "One more", phone: "9899999999" })).status).toBe(429);
  });

  it("makes the shop a favourite when it goes live, unless the builder blocked it", async () => {
    await sendInvite({ name: "Sita", email: "new@v.in" });
    clients.insert({ _id: "64b000000000000000000a03", name: "Third Builder" });
    invites.insert({ clientId: "64b000000000000000000a03", invitedBy: ADMIN, name: "Sita", phone: "9811111111", status: "pending" });
    links.insert({ vendorId: SETUP_SHOP, clientId: "64b000000000000000000a03", blockedByClient: true, isFavourite: false });

    expect(await claimInvitesForVendor({ _id: SETUP_SHOP, email: "new@v.in", phone: "9811111111" })).toBe(2);
    const mine = links.docs.find((l: any) => String(l.clientId) === COMPANY);
    expect(mine).toMatchObject({ isFavourite: true, source: "invite" });
    const blocked = links.docs.find((l: any) => String(l.clientId) === "64b000000000000000000a03");
    expect(blocked).toMatchObject({ isFavourite: false, blockedByClient: true });
    expect(invites.docs.every((i: any) => i.status === "joined" && String(i.vendorId) === SETUP_SHOP)).toBe(true);
  });
});

describe("vendor: customers", () => {
  it("lists builders who ordered or invited, without revealing blocks or favourites", async () => {
    await linkForOrder(SHOP, COMPANY, new Date("2026-12-01"));
    await recordReceivedOrder(SHOP, COMPANY, 1500000);
    await setPref(SHOP, { isFavourite: true }); // the vendor must not see this
    links.insert({ vendorId: SHOP, clientId: OTHER_COMPANY, blockedByClient: true, source: "block" }); // never ordered

    const { status, body } = await listCustomers();
    expect(status).toBe(200);
    expect(body.data.customers).toEqual([
      expect.objectContaining({ name: "Patil Constructions", city: "Nanded", orderCount: 1, totalValue: 1500000, blocked: false }),
    ]);
    expect(JSON.stringify(body)).not.toContain("isFavourite");
    expect(JSON.stringify(body)).not.toContain("blockedByClient");
  });

  it("keeps the first order date and moves the last one forward", async () => {
    await linkForOrder(SHOP, COMPANY, new Date("2026-12-05"));
    await linkForOrder(SHOP, COMPANY, new Date("2026-12-01"));
    await linkForOrder(SHOP, COMPANY, new Date("2026-12-09"));
    expect(links.docs).toHaveLength(1);
    expect(links.docs[0].firstOrderAt).toContain("2026-12-01");
    expect(links.docs[0].lastOrderAt).toContain("2026-12-09");
  });

  it("sets credit terms and blocks a builder, which the builder's side then sees", async () => {
    await linkForOrder(SHOP, COMPANY, new Date());
    const linkId = (await listCustomers()).body.data.customers[0].linkId;
    const patch = (body: Record<string, unknown>) =>
      customer.PATCH(req("PATCH", `/api/vendor/links/${linkId}`, SHOP_LOGIN, body), ctx("id", linkId)).then(json);

    expect((await patch({ creditLimit: 5000000, creditDays: 30 })).body.data).toMatchObject({ creditLimit: 5000000, creditDays: 30 });
    expect((await patch({ creditDays: 400 })).body.field).toBe("creditDays");
    expect((await patch({ creditLimit: 10.5 })).body.field).toBe("creditLimit");

    expect((await patch({ blocked: true })).body.data.blocked).toBe(true);
    expect(await blockBetween(SHOP, COMPANY)).toBe("vendor");
    expect(await blockedVendorIds(COMPANY)).toEqual([SHOP]);
    const seen = (await listSuppliers()).body.data.suppliers[0];
    expect(seen).toMatchObject({ available: false, blocked: false });
  });

  it("can't change another vendor's customer", async () => {
    links.insert({ _id: "64b0000000000000000000c1", vendorId: SHOP_2, clientId: COMPANY, firstOrderAt: new Date().toISOString() });
    const res = await customer.PATCH(req("PATCH", "/x", SHOP_LOGIN, { blocked: true }), ctx("id", "64b0000000000000000000c1"));
    expect(res.status).toBe(404);
    expect(links.docs[0].blockedByVendor).toBeFalsy();
  });

  it("is for vendors only", async () => {
    expect((await customers.GET(req("GET", "/api/vendor/links", ADMIN))).status).toBe(403);
  });
});
