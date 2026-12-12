// POST /api/vendor/invites (Xsite-Vendor-Plan.md step 14). getSession, SMS, email
// and the database are replaced; the route's own rules are real.

/* eslint-disable @typescript-eslint/no-explicit-any -- Mongo mocks */
jest.mock("@/lib/db", () => ({ __esModule: true, default: jest.fn(async () => undefined) }));
jest.mock("@/lib/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock("@/lib/auth/session", () => ({ ...jest.requireActual("@/lib/auth/session"), getSession: jest.fn() }));
jest.mock("@/lib/transporter", () => ({ transporter: { sendMail: jest.fn(async () => ({})) } }));
jest.mock("@/lib/services/sms", () => ({ sendSms: jest.fn(async () => ({ sent: true })), smsConfigured: () => true }));
jest.mock("@react-email/components", () => ({ ...jest.requireActual("@react-email/components"), render: jest.fn(async () => "<html/>") }));

import { NextRequest } from "next/server";
import { POST } from "./route";
import { getSession } from "@/lib/auth/session";
import { Client } from "@/lib/models/super-admin/Client";
import { Vendor } from "@/lib/models/Xsite/Vendor";
import { VendorInvite } from "@/lib/models/Xsite/VendorInvite";
import { VendorLink } from "@/lib/models/Xsite/VendorLink";
import { sendSms } from "@/lib/services/sms";
import { transporter } from "@/lib/transporter";

const CLIENT = "64b000000000000000000a01";
const OTHER_CLIENT = "64b000000000000000000a02";
const VENDOR = "64b000000000000000000f01";
const ownerSession = { kind: "user", userType: "users", loginUserId: "64b000000000000000000b01", email: "o@x.com", userId: CLIENT, role: null, clientIds: [CLIENT], vendorId: null };
const staffSession = { ...ownerSession, userType: "staff", role: "manager" };
const vendorSession = { kind: "user", userType: "vendor", loginUserId: "l1", email: "s@x.com", userId: VENDOR, role: "vendor", clientIds: [], vendorId: VENDOR, vendorStatus: "active" };
const as = (session: any) => (getSession as jest.Mock).mockResolvedValue(session);

const lean = (value: unknown) => {
  const q: any = { select: () => q, lean: async () => value };
  return q;
};

let shop: any;
let existing: any;
let sentToday: number;

beforeEach(() => {
  jest.restoreAllMocks();
  (sendSms as jest.Mock).mockClear().mockResolvedValue({ sent: true });
  (transporter.sendMail as jest.Mock).mockClear().mockResolvedValue({});
  shop = null;
  existing = null;
  sentToday = 0;
  as(ownerSession);
  jest.spyOn(Vendor, "findOne").mockImplementation((() => lean(shop)) as any);
  jest.spyOn(VendorInvite, "findOne").mockImplementation((() => lean(existing)) as any);
  jest.spyOn(VendorInvite, "countDocuments").mockImplementation((async () => sentToday) as any);
  jest.spyOn(VendorInvite, "create").mockImplementation((async (doc: any) => ({ _id: "new-invite", ...doc })) as any);
  jest.spyOn(VendorInvite, "updateOne").mockResolvedValue({} as any);
  jest.spyOn(VendorLink, "updateOne").mockResolvedValue({} as any);
  jest.spyOn(Client as any, "findById").mockReturnValue(lean({ name: "Om Builders" }));
});

const invite = (body: unknown) => POST(new NextRequest("http://localhost/api/vendor/invites", { method: "POST", body: JSON.stringify(body) }));

describe("POST /api/vendor/invites", () => {
  it("sends an SMS and an email to a new supplier and saves the invite", async () => {
    const res = await invite({ clientId: CLIENT, name: "  Patil   Steel ", phone: "+91 98765 43210", email: "Patil@Example.com" });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data).toEqual(expect.objectContaining({ result: "sent", sentBy: { sms: true, email: true } }));
    expect(json.data.shareMessage).toContain("Om Builders");
    expect(json.message).toBe("Invite sent to Patil Steel by SMS and email");

    expect(sendSms).toHaveBeenCalledWith("supplierInvite", "9876543210", expect.objectContaining({ builder: "Om Builders" }));
    expect(transporter.sendMail).toHaveBeenCalledWith(expect.objectContaining({ to: "patil@example.com" }));
    expect(VendorInvite.create).toHaveBeenCalledWith(
      expect.objectContaining({ clientId: CLIENT, name: "Patil Steel", phone: "9876543210", email: "patil@example.com", sendCount: 1 })
    );
  });

  it("saves the invite for sharing when SMS isn't set up", async () => {
    (sendSms as jest.Mock).mockResolvedValue({ sent: false, reason: "not_configured" });
    const json = await (await invite({ clientId: CLIENT, name: "Patil Steel", phone: "9876543210" })).json();
    expect(json.data).toEqual(expect.objectContaining({ result: "saved", sentBy: { sms: false, email: false } }));
    expect(json.data.shareMessage).toContain("http");
    expect(VendorInvite.create).toHaveBeenCalledWith(expect.objectContaining({ sendCount: 0 }));
  });

  it("adds a supplier that's already live straight to favourites, without sending anything", async () => {
    shop = { _id: VENDOR, shopName: "Sharma Traders", status: "active" };
    const json = await (await invite({ clientId: CLIENT, name: "Sharma", phone: "9876543210" })).json();
    expect(json.data).toEqual({ result: "linked", shopName: "Sharma Traders" });
    expect(VendorLink.updateOne).toHaveBeenCalledWith(
      { vendorId: VENDOR, clientId: CLIENT },
      { $set: { isFavourite: true }, $setOnInsert: { source: "invite" } },
      expect.anything()
    );
    expect(sendSms).not.toHaveBeenCalled();
    expect(VendorInvite.create).not.toHaveBeenCalled();
  });

  it("keeps the invite for a registered shop that isn't live yet, without sending", async () => {
    shop = { _id: VENDOR, shopName: "Sharma Traders", status: "setup" };
    const json = await (await invite({ clientId: CLIENT, name: "Sharma", email: "s@x.com" })).json();
    expect(json.data.result).toBe("registered");
    expect(VendorInvite.create).toHaveBeenCalledWith(expect.objectContaining({ email: "s@x.com", sendCount: 0 }));
    expect(transporter.sendMail).not.toHaveBeenCalled();
  });

  it("resends after a day, but not the same day or more than 3 times", async () => {
    existing = { _id: "inv1", status: "sent", sendCount: 1, lastSentAt: new Date() };
    expect((await invite({ clientId: CLIENT, name: "Patil", phone: "9876543210" })).status).toBe(429);

    existing = { _id: "inv1", status: "sent", sendCount: 3, lastSentAt: new Date(Date.now() - 3 * 86_400_000) };
    expect((await invite({ clientId: CLIENT, name: "Patil", phone: "9876543210" })).status).toBe(429);

    existing = { _id: "inv1", status: "sent", sendCount: 1, lastSentAt: new Date(Date.now() - 2 * 86_400_000) };
    const res = await invite({ clientId: CLIENT, name: "Patil", phone: "9876543210" });
    expect(res.status).toBe(200);
    expect(VendorInvite.updateOne).toHaveBeenCalledWith({ _id: "inv1" }, expect.objectContaining({ $inc: { sendCount: 1 } }));
    expect(VendorInvite.create).not.toHaveBeenCalled();
  });

  it("limits a company to 20 invites a day", async () => {
    sentToday = 20;
    expect((await invite({ clientId: CLIENT, name: "Patil", phone: "9876543210" })).status).toBe(429);
    expect(sendSms).not.toHaveBeenCalled();
  });

  it("checks the details", async () => {
    const field = async (body: any) => (await (await invite({ clientId: CLIENT, ...body })).json()).field;
    expect(await field({ name: "P", phone: "9876543210" })).toBe("name");
    expect(await field({ name: "Patil" })).toBe("phone");
    expect(await field({ name: "Patil", phone: "12345" })).toBe("phone");
    expect(await field({ name: "Patil", email: "not-an-email" })).toBe("email");
  });

  it("lets only the company owner invite, for their own company", async () => {
    as(staffSession);
    expect((await invite({ clientId: CLIENT, name: "Patil", phone: "9876543210" })).status).toBe(403);
    as(ownerSession);
    expect((await invite({ clientId: OTHER_CLIENT, name: "Patil", phone: "9876543210" })).status).toBe(403);
    as(vendorSession);
    expect((await invite({ clientId: CLIENT, name: "Patil", phone: "9876543210" })).status).toBe(403);
    expect(sendSms).not.toHaveBeenCalled();
  });
});
