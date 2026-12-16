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
jest.mock("@/lib/services/pushNotificationService", () => ({
  PushNotificationService: { sendToUsers: jest.fn(async () => undefined), sendToClientAdmins: jest.fn(async () => undefined) },
}));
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
// Supplier lists include what is owed, read from orders (none in these tests)
jest.mock("@/lib/models/Xsite/MaterialOrder", () => {
  const actual = jest.requireActual("@/lib/models/Xsite/MaterialOrder");
  const { memoryCollection } = jest.requireActual("@/lib/testing/memoryMongo");
  return { ...actual, MaterialOrder: memoryCollection() };
});
jest.mock("@/lib/models/Project", () => {
  const { memoryCollection } = jest.requireActual("@/lib/testing/memoryMongo");
  return { Projects: memoryCollection() };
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
import { Projects } from "@/lib/models/Project";
import { MaterialOrder } from "@/lib/models/Xsite/MaterialOrder";
import { Vendor } from "@/lib/models/Xsite/Vendor";
import { VendorInvite } from "@/lib/models/Xsite/VendorInvite";
import { VendorLink } from "@/lib/models/Xsite/VendorLink";
import { PushNotificationService } from "@/lib/services/pushNotificationService";
import { transporter } from "@/lib/transporter";
import { resetMemoryRateLimits } from "@/lib/utils/rateLimit";
import * as suppliers from "@/app/api/suppliers/route";
import * as supplier from "@/app/api/suppliers/[vendorId]/route";
import * as invite from "@/app/api/suppliers/invite/route";
import * as inviteOne from "@/app/api/suppliers/invite/[id]/route";
import * as customers from "@/app/api/vendor/links/route";
import * as customer from "@/app/api/vendor/links/[id]/route";
import * as respond from "@/app/api/vendor/links/[id]/respond/route";
import * as search from "@/app/api/suppliers/search/route";
import * as connectRoute from "@/app/api/suppliers/[vendorId]/connect/route";
import * as customerPage from "@/app/api/vendor/customers/[clientId]/route";
import { blockBetween, blockedVendorIds, claimInvitesForVendor, connectionBetween, linkForOrder, recordReceivedOrder } from "./vendorLinks";

const vendors = Vendor as any;
const clients = Client as any;
const links = VendorLink as any;
const invites = VendorInvite as any;
const orders = MaterialOrder as any;
const projects = Projects as any;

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
const findShops = async (q: string, login = ADMIN) =>
  json(await search.GET(req("GET", `/api/suppliers/search?clientId=${COMPANY}&q=${encodeURIComponent(q)}`, login)));
const askToConnect = async (vendorId: string, login = ADMIN, body: Record<string, unknown> = {}) =>
  json(await connectRoute.POST(req("POST", `/api/suppliers/${vendorId}/connect`, login, { clientId: COMPANY, ...body }), ctx("vendorId", vendorId)));
const takeBack = async (vendorId: string, login = ADMIN) =>
  json(await connectRoute.DELETE(req("DELETE", `/api/suppliers/${vendorId}/connect?clientId=${COMPANY}`, login), ctx("vendorId", vendorId)));
const openCustomer = async (clientId: string, login = SHOP_LOGIN) =>
  json(await customerPage.GET(req("GET", `/api/vendor/customers/${clientId}`, login), ctx("clientId", clientId)));
const answer = async (linkId: string, accept: unknown, login = SHOP_LOGIN) =>
  json(await respond.POST(req("POST", `/api/vendor/links/${linkId}/respond`, login, { accept }), ctx("id", linkId)));

beforeEach(() => {
  process.env.JWT_SECRET = "test-jwt-secret";
  for (const c of [vendors, clients, links, invites, orders, projects]) c.reset();
  resetMemoryRateLimits();
  (transporter.sendMail as jest.Mock).mockClear();
  (PushNotificationService.sendToUsers as jest.Mock).mockClear();
  (PushNotificationService.sendToClientAdmins as jest.Mock).mockClear();

  mockLogins[ADMIN] = { _id: ADMIN, email: "admin@build.in", userType: "admin", tokenVersion: 0 };
  mockLogins[STAFF] = { _id: STAFF, email: "site@build.in", userType: "staff", tokenVersion: 0 };
  mockLogins[SHOP_LOGIN] = { _id: SHOP_LOGIN, email: "shop@v.in", userType: "vendor", tokenVersion: 0 };
  mockLogins[OTHER_ADMIN] = { _id: OTHER_ADMIN, email: "admin@other.in", userType: "admin", tokenVersion: 0 };
  mockAdmins.a = { _id: "64b000000000000000000a11", email: "admin@build.in", clientId: COMPANY };
  mockAdmins.b = { _id: "64b000000000000000000a12", email: "admin@other.in", clientId: OTHER_COMPANY };
  mockStaff.s = { _id: "64b000000000000000000d01", email: "site@build.in", role: "site-engineer", clients: [{ clientId: COMPANY }] };

  clients.insert({ _id: COMPANY, name: "Patil Constructions", phoneNumber: "9000000001", city: "Nanded" });
  clients.insert({ _id: OTHER_COMPANY, name: "Other Builders", phoneNumber: "9000000002", city: "Pune" });
  vendors.insert({ _id: SHOP, email: "shop@v.in", phone: "9876543210", shopName: "Shree Cement Traders", ownerName: "Ravi", status: "active", address: { line: "Shop 4, Vazirabad", city: "Nanded", state: "Maharashtra", pincode: "431601" }, categories: ["Cement"] });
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

  it("asks a shop that is already live to connect instead of inviting it", async () => {
    const { body } = await sendInvite({ name: "Ravi", phone: "9876543210" });
    expect(body.data).toMatchObject({ kind: "linked", shopName: "Shree Cement Traders" });
    expect(body.message).toContain("once they accept");
    expect(invites.docs).toHaveLength(0);
    expect(links.docs[0]).toMatchObject({ isFavourite: true, status: "requested" });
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
    // joined from this builder's invite: connected, so it can order at once
    expect(mine).toMatchObject({ isFavourite: true, source: "invite", status: "connected" });
    expect(await connectionBetween(SETUP_SHOP, COMPANY)).toBe("connected");
    const blocked = links.docs.find((l: any) => String(l.clientId) === "64b000000000000000000a03");
    expect(blocked).toMatchObject({ isFavourite: false, blockedByClient: true });
    expect(invites.docs.every((i: any) => i.status === "joined" && String(i.vendorId) === SETUP_SHOP)).toBe(true);
  });
});

describe("connecting: the builder asks, the shop accepts", () => {
  it("finds live shops by name, owner, address, city or pin code, with the full address", async () => {
    for (const q of ["shree", "RAVI", "vazirabad", "431601"]) {
      const { status, body } = await findShops(q);
      expect(status).toBe(200);
      expect(body.data.shops.map((s: any) => s.vendorId)).toEqual([SHOP]);
    }
    const { body } = await findShops("nanded");
    // live shops only: not the one still in setup
    expect(body.data.shops.map((s: any) => s.shopName)).toEqual(["Shree Cement Traders", "Steel House"]);
    expect(body.data.shops[0]).toMatchObject({
      address: { line: "Shop 4, Vazirabad", city: "Nanded", state: "Maharashtra", pincode: "431601" },
      connection: "none",
      // no phone number until the shop accepts
      phone: null,
    });
    expect((await findShops("s")).body.data.shops).toEqual([]);
    // regex characters are searched as text
    expect((await findShops("(.*")).status).toBe(200);
  });

  it("sends a request the shop sees, accepts, and then the builder can order", async () => {
    const sent = await askToConnect(SHOP, ADMIN, { note: "Need 200 bags a month" });
    expect(sent.status).toBe(200);
    expect(sent.body.data).toMatchObject({ connection: "requested", already: false });
    expect(PushNotificationService.sendToUsers).toHaveBeenCalledWith(
      [SHOP],
      "New customer request",
      expect.stringContaining("Patil Constructions"),
      expect.objectContaining({ category: "vendor_customer", action: "link_request" }),
      expect.anything()
    );
    // asking again changes nothing and sends no second push
    expect((await askToConnect(SHOP)).body.data).toMatchObject({ connection: "requested", already: true });
    expect(PushNotificationService.sendToUsers).toHaveBeenCalledTimes(1);

    // the shop sees the request, but not yet as a customer
    const seen = await listCustomers();
    expect(seen.body.data.customers).toEqual([]);
    expect(seen.body.data.requests).toEqual([
      expect.objectContaining({ clientId: COMPANY, name: "Patil Constructions", city: "Nanded", note: "Need 200 bags a month" }),
    ]);
    expect((await findShops("shree")).body.data.shops[0].connection).toBe("requested");
    expect(await connectionBetween(SHOP, COMPANY)).toBe("requested");

    const accepted = await answer(seen.body.data.requests[0].linkId, true);
    expect(accepted.status).toBe(200);
    expect(accepted.body.data.connection).toBe("connected");
    expect(PushNotificationService.sendToClientAdmins).toHaveBeenCalledWith(
      COMPANY,
      "Shop accepted your request",
      expect.stringContaining("Shree Cement Traders"),
      expect.objectContaining({ category: "vendor_link", vendorId: SHOP, action: "connected" }),
      expect.anything()
    );
    expect(await connectionBetween(SHOP, COMPANY)).toBe("connected");
    // now a customer, and the builder sees the phone number
    expect((await listCustomers()).body.data.customers.map((c: any) => c.clientId)).toEqual([COMPANY]);
    expect((await findShops("shree")).body.data.shops[0]).toMatchObject({ connection: "connected", phone: "9876543210" });
    expect((await listSuppliers()).body.data.suppliers[0]).toMatchObject({ vendorId: SHOP, connection: "connected" });
    // answering twice is refused
    expect((await answer(seen.body.data.requests[0].linkId, false)).status).toBe(409);
  });

  it("after a decline, waits a day before the builder can ask again", async () => {
    await askToConnect(SHOP);
    const linkId = links.docs[0]._id;
    expect((await answer(String(linkId), false)).body.data.connection).toBe("declined");
    expect(PushNotificationService.sendToClientAdmins).toHaveBeenCalledWith(COMPANY, "Shop declined your request", expect.any(String), expect.anything(), expect.anything());

    const again = await askToConnect(SHOP);
    expect(again.status).toBe(429);
    expect(again.body.code).toBe("declined_recently");

    links.docs[0].respondedAt = new Date(Date.now() - 25 * 60 * 60 * 1000);
    expect((await askToConnect(SHOP)).body.data.connection).toBe("requested");
  });

  it("lets the builder take back a request the shop hasn't answered", async () => {
    await askToConnect(SHOP);
    expect((await takeBack(SHOP)).status).toBe(200);
    expect(await connectionBetween(SHOP, COMPANY)).toBe("none");
    expect((await listCustomers()).body.data.requests).toEqual([]);
    expect((await takeBack(SHOP)).status).toBe(409);
  });

  it("is for the owner and admins, to live shops that haven't blocked them", async () => {
    expect((await askToConnect(SHOP, STAFF)).status).toBe(403);
    expect((await askToConnect(SHOP, SHOP_LOGIN)).status).toBe(403);
    expect((await askToConnect(SETUP_SHOP)).body.code).toBe("vendor_unavailable");
    expect((await askToConnect("64b000000000000000000fff")).status).toBe(404);
    // staff may search, though
    expect((await findShops("shree", STAFF)).status).toBe(200);
    expect((await findShops("shree", OTHER_ADMIN)).status).toBe(403);

    links.insert({ vendorId: SHOP_2, clientId: COMPANY, status: "none", blockedByVendor: true });
    expect((await askToConnect(SHOP_2)).status).toBe(403);
    // a shop that blocked the builder doesn't show in its search
    expect((await findShops("steel")).body.data.shops).toEqual([]);
  });

  it("keeps a shop's answers to its own requests", async () => {
    await askToConnect(SHOP);
    const linkId = String(links.docs[0]._id);
    mockLogins["64b000000000000000000009"] = { _id: "64b000000000000000000009", email: "steel@v.in", userType: "vendor", tokenVersion: 0 };
    expect((await answer(linkId, true, "64b000000000000000000009")).status).toBe(404);
    expect((await answer(linkId, "yes")).status).toBe(400);
    expect((await answer(linkId, true, ADMIN)).status).toBe(403);
  });

  it("treats a request saved without a status as pending, so the shop still sees and answers it", async () => {
    // What a server started before the status field existed saved: no status
    links.insert({ vendorId: SHOP, clientId: COMPANY, source: "request", createdAt: new Date("2026-12-15T05:20:00Z") });
    links.docs[0].status = undefined;

    expect(await connectionBetween(SHOP, COMPANY)).toBe("requested");
    expect((await findShops("shree")).body.data.shops[0].connection).toBe("requested");
    const seen = (await listCustomers()).body.data.requests;
    expect(seen).toEqual([expect.objectContaining({ clientId: COMPANY, name: "Patil Constructions" })]);
    expect(seen[0].requestedAt).toBeTruthy();

    expect((await answer(seen[0].linkId, true)).body.data.connection).toBe("connected");
    expect(await connectionBetween(SHOP, COMPANY)).toBe("connected");
  });

  it("never connects a pair by favouriting or blocking", async () => {
    await setPref(SHOP, { isFavourite: true });
    expect(await connectionBetween(SHOP, COMPANY)).toBe("none");
    // links made before requests existed have no status and count as connected
    links.insert({ vendorId: SHOP_2, clientId: COMPANY, source: "order", firstOrderAt: new Date() });
    expect(await connectionBetween(SHOP_2, COMPANY)).toBe("connected");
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

describe("vendor: one customer's page", () => {
  const PROJECT = "64b000000000000000000b01";
  const at = (iso: string) => new Date(iso);
  const order = (id: string, status: string, timeline: [string, string][], extra: Record<string, unknown> = {}) =>
    orders.insert({
      _id: id,
      orderNo: `ORD-${id.slice(-2)}`,
      vendorId: SHOP,
      clientId: COMPANY,
      projectId: PROJECT,
      status,
      items: [{ name: "OPC 53 Cement", unit: "bags", qty: 100, qtyDelivered: status === "received" ? 100 : 0, priceAtOrder: 38000, gstRate: 0 }],
      totals: { goods: 3800000, gst: 0, delivery: 0, grand: 3800000 },
      payment: { status: "unpaid", amountPaid: 0, history: [] },
      deliveryAddress: { city: "Nanded" },
      timeline: timeline.map(([st, when]) => ({ status: st, at: at(when), byType: "vendor" })),
      createdAt: at(timeline[0][1]),
      ...extra,
    });

  beforeEach(() => {
    projects.insert({ _id: PROJECT, name: "Green Valley" });
    links.insert({ vendorId: SHOP, clientId: COMPANY, status: "connected", respondedAt: at("2026-11-01T10:00:00Z"), creditLimit: 5000000, creditDays: 15 });
  });

  it("lists every order with its dates, totals and what's owed", async () => {
    order("64b000000000000000000e01", "received", [
      ["placed", "2026-11-02T09:00:00Z"],
      ["accepted", "2026-11-02T10:00:00Z"],
      ["dispatched", "2026-11-03T08:00:00Z"],
      ["delivered", "2026-11-03T12:00:00Z"],
      ["received", "2026-11-03T13:00:00Z"],
    ], { requiredBy: at("2026-11-04T00:00:00Z"), payment: { status: "partial", amountPaid: 1000000, history: [{ amount: 1000000, method: "upi", at: at("2026-11-05T00:00:00Z"), byName: "Asha" }] } });
    order("64b000000000000000000e02", "placed", [["placed", "2026-12-10T09:00:00Z"]]);
    order("64b000000000000000000e03", "rejected", [["placed", "2026-12-01T09:00:00Z"], ["rejected", "2026-12-01T11:00:00Z"]], { closedReason: "Out of stock" });
    // a staff request the builder's admin hasn't approved: never shown to the shop
    order("64b000000000000000000e04", "requested", [["requested", "2026-12-11T09:00:00Z"]]);

    const { status, body } = await openCustomer(COMPANY);
    expect(status).toBe(200);
    const d = body.data;
    expect(d.customer).toMatchObject({ name: "Patil Constructions", phone: "9000000001", city: "Nanded", creditLimit: 5000000, creditDays: 15, blocked: false });
    expect(d.stats).toMatchObject({ orderCount: 2, totalValue: 7600000, openOrders: 1, completedOrders: 1 });
    expect(new Date(d.stats.firstOrderAt).toISOString()).toBe("2026-11-02T09:00:00.000Z");
    expect(new Date(d.stats.lastOrderAt).toISOString()).toBe("2026-12-10T09:00:00.000Z");
    expect(d.balance).toMatchObject({ billed: 3800000, paid: 1000000, due: 2800000 });

    expect(d.orders.map((o: any) => o.orderNo)).toEqual(["ORD-02", "ORD-03", "ORD-01"]);
    const done = d.orders.find((o: any) => o.orderNo === "ORD-01");
    expect(done).toMatchObject({ status: "received", projectName: "Green Valley", deliveryCity: "Nanded", grand: 3800000, due: 2800000, paymentStatus: "partial" });
    expect(Object.fromEntries(Object.entries(done.dates).map(([k, v]) => [k, v && new Date(v as string).toISOString()]))).toEqual({
      orderedAt: "2026-11-02T09:00:00.000Z",
      requiredBy: "2026-11-04T00:00:00.000Z",
      acceptedAt: "2026-11-02T10:00:00.000Z",
      packedAt: null,
      dispatchedAt: "2026-11-03T08:00:00.000Z",
      deliveredAt: "2026-11-03T12:00:00.000Z",
      receivedAt: "2026-11-03T13:00:00.000Z",
      closedAt: null,
    });
    const rejected = d.orders.find((o: any) => o.orderNo === "ORD-03");
    expect(rejected.closedReason).toBe("Out of stock");
    expect(new Date(rejected.dates.closedAt).toISOString()).toBe("2026-12-01T11:00:00.000Z");
    expect(d.payments).toEqual([expect.objectContaining({ orderNo: "ORD-01", amount: 1000000, method: "upi", byName: "Asha" })]);
  });

  it("is only open for the shop's own customers", async () => {
    // another company that only asked to connect, never accepted or ordered
    links.insert({ vendorId: SHOP, clientId: OTHER_COMPANY, status: "requested" });
    expect((await openCustomer(OTHER_COMPANY)).status).toBe(404);
    expect((await openCustomer("not-an-id")).status).toBe(404);
    // builders can't use the shop's page
    expect((await openCustomer(COMPANY, ADMIN)).status).toBe(403);
  });
});
