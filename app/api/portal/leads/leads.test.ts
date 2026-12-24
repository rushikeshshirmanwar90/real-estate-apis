/* eslint-disable @typescript-eslint/no-explicit-any -- loose test payloads */
// The lead chat end to end, against a throwaway MongoDB: the public enquiry page, WhatsApp
// messages from WA Hub, invitations and the portal's Leads tab. Nothing is sent.
jest.mock("@/lib/redis", () => ({ client: null, safeRedisOperation: async (_: unknown, fallback: unknown) => fallback }));
jest.mock("@/lib/db", () => ({ __esModule: true, default: jest.fn(async () => undefined) }));
jest.mock("@/lib/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
const notify = jest.fn();
jest.mock("@/lib/utils/notificationSender", () => ({
  resolveRecipientsFromDB: async () => [{ userId: "owner", userType: "admin" }],
  sendNotificationsToRecipients: (o: any) => notify(o),
}));

import { NextRequest } from "next/server";
import { Types } from "mongoose";
import { signUserToken } from "@/lib/auth/session";
import { Building } from "@/lib/models/Building";
import { LeadEnquiry } from "@/lib/models/LeadEnquiry";
import { Projects } from "@/lib/models/Project";
import * as ClientModels from "@/lib/models/super-admin/Client";
import { LoginUser } from "@/lib/models/Xsite/LoginUsers";
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import { resetMemoryRateLimits } from "@/lib/utils/rateLimit";
import * as enquiry from "@/app/api/public/enquiry/[code]/route";
import { POST as incoming } from "@/app/api/whatsapp/incoming/route";
import * as lead from "./[id]/route";
import * as invite from "./invite/route";
import { GET as list } from "./route";
import { GET as recipients } from "../whatsapp/recipients/route";
import { PATCH as settings } from "./settings/route";

const HUB_KEY = "hub-key-for-tests-0123456789";
let owner: string, stranger: string, company: Types.ObjectId, code: string;

const call = async (handler: any, method: string, { token, body, params = {}, headers = {}, query = "" }: any = {}) => {
  const req = new NextRequest(`http://localhost/x${query}`, {
    method,
    headers: { ...(token && { authorization: `Bearer ${token}` }), ...headers },
    ...(body && { body: JSON.stringify(body) }),
  });
  const res = await handler(req, { params: Promise.resolve(params) });
  const json = await res.json();
  return { status: res.status, data: json.data, message: json.message };
};
const login = async (email: string) => {
  const _id = new Types.ObjectId(), clientId = new Types.ObjectId();
  await LoginUser.collection.insertOne({ _id, email, userType: "clients", tokenVersion: 0 } as any);
  await (ClientModels as any).Client.collection.insertOne({ _id: clientId, email, name: "Acme Homes", phoneNumber: email } as any);
  return { token: signUserToken({ _id }), clientId };
};
const leads = async (token = owner) => (await call(list, "GET", { token })).data.leads;
const settled = () => new Promise((r) => setTimeout(r, 50));

let n = 0;
const web = (session: string, text: string, messageId = `m${++n}`) => call(enquiry.POST, "POST", { params: { code }, body: { session, text, messageId } });
const wa = (text: string, over: any = {}) =>
  call(incoming, "POST", { token: HUB_KEY, body: { event: "message", phone: "919876543210", name: "Asha", text, messageId: `w${++n}`, ...over } });
const said = (r: any) => r.data.replies.map((x: any) => x.text).join("\n");

beforeAll(async () => {
  process.env.JWT_SECRET = "test-jwt-secret";
  await startTestDatabase();
  await LeadEnquiry.init();
}, 60_000);
afterAll(stopTestDatabase);

beforeEach(async () => {
  await clearTestDatabase();
  resetMemoryRateLimits();
  notify.mockClear();
  const a = await login("owner@a.in"), b = await login("owner@b.in");
  [owner, stranger, company] = [a.token, b.token, a.clientId];
  const projectId = new Types.ObjectId();
  await Projects.collection.insertOne({ _id: projectId, name: "Green Park", clientId: company, area: "Baner", city: "Pune", images: ["https://img.test/site.jpg"] } as any);
  const unit = (unitNumber: string, price: number, over: any = {}) => ({ unitNumber, type: "2BHK", area: 900, price, status: "Available", ...over });
  await Building.create({
    name: "Tower A", projectId, clientId: company, totalFloors: 1,
    floors: [{ floorNumber: 1, floorName: "1st Floor", totalUnits: 5, units: [
      unit("101", 5_000_000), unit("102", 5_500_000),
      unit("103", 5_200_000, { status: "Reserved" }),
      unit("104", 5_100_000, { status: "Booked", sold: true, customerInfo: { name: "Secret Buyer", phone: "9000000000" } }),
      unit("105", 5_300_000, { customerInfo: { name: "Secret Buyer" } }),
    ] }],
  });
  Object.assign(process.env, { WA_HUB_URL: "http://hub.test", WA_HUB_API_KEY: HUB_KEY, WHATSAPP_CLIENT_IDS: String(company) });
  code = (await call(settings, "PATCH", { token: owner, body: { linkOn: true } })).data.code;
});

describe("enquiry page", () => {
  const open = async (headers = {}) => (await call(enquiry.GET, "GET", { params: { code }, headers })).data;

  it("takes a visitor from hello to a booked visit and shows the lead to the owner", async () => {
    const { session, messages, started } = await open();
    expect([started, messages[0].text.includes("Acme Homes"), await LeadEnquiry.countDocuments()]).toEqual([false, true, 0]);
    await web(session, "2BHK under 60 lakh");
    expect(await leads()).toEqual([]); // no number yet
    expect((await call(list, "GET", { token: owner })).data.unfinished).toBe(1);
    await web(session, "Ravi");
    const flats = await web(session, "98765 43210");
    expect(said(flats)).toContain("Flat 102");
    // Only flats that can be bought, and nothing about buyers
    expect(said(flats)).not.toMatch(/103|104|105|Secret/);
    expect(flats.data.replies[1].imageUrl).toBe("https://img.test/site.jpg");
    for (const t of ["1", "1", "2", "1", "1"]) await web(session, t);

    const [l] = await leads();
    expect(l).toMatchObject({ name: "Ravi", phone: "9876543210", status: "Visit booked", heat: "Hot", needsTeam: true, answers: { type: "2BHK", budgetMax: 6_000_000, timeline: "1m", loan: true }, visit: { slot: "afternoon", flat: "Flat 102, Green Park" } });
    expect((await LeadEnquiry.findOne().lean() as any).expiresAt).toBeUndefined();
    await settled();
    expect(notify.mock.calls.map(([o]: any) => o.title)).toEqual(["New lead", "Site visit requested"]);

    const again = await open({ "x-enquiry-session": session });
    expect(again.started).toBe(true);
    expect(again.messages.at(-1).text).toContain("Flat 102, Green Park");
  });

  it("gives the same answer to a repeated message and keeps every one of two sent at once", async () => {
    const { session } = await open();
    const [a, b] = [await web(session, "2BHK", "same"), await web(session, "2BHK", "same")];
    expect(b.data).toEqual(a.data);
    await Promise.all([web(session, "60 lakh"), web(session, "hello?")]);
    const doc = (await LeadEnquiry.findOne().lean()) as any;
    expect(doc.messages.filter((m: any) => m.from === "lead").map((m: any) => m.text).sort()).toEqual(["2BHK", "60 lakh", "hello?"]);
  });

  it("is closed when turned off, for wrong codes, bad input and too many new chats", async () => {
    expect((await call(enquiry.GET, "GET", { params: { code: "ZZZZZZZZ" } })).status).toBe(404);
    expect((await web("short", "hi")).status).toBe(400);
    const { session } = await open();
    expect((await web(session, "x".repeat(501))).status).toBe(400);
    const s = (i: number) => String(i).padStart(32, "a");
    for (let i = 0; i < 20; i++) expect((await web(s(i), "hi")).status).toBe(200);
    expect((await web(s(99), "hi")).status).toBe(429);
    await call(settings, "PATCH", { token: owner, body: { linkOn: false } });
    expect((await call(enquiry.GET, "GET", { params: { code } })).status).toBe(404);
  });
});

describe("WhatsApp", () => {
  it("answers only people who used the link or were invited, and only WA Hub", async () => {
    expect((await call(incoming, "POST", { token: "wrong", body: {} })).status).toBe(401);
    expect((await wa("hi, are you free tonight?")).data.replies).toEqual([]);
    expect(await LeadEnquiry.countDocuments()).toBe(0);

    const hello = await wa(`Hi, I'm looking for a home. (Code: ${code})`);
    expect(said(hello)).toContain("Hello Asha");
    expect(said(hello)).toMatch(/\*1\.\* 2BHK, from ₹50 L/);
    expect(said(await wa("1"))).toContain("budget");
    expect((await leads())[0]).toMatchObject({ channel: "whatsapp", phone: "9876543210", name: "Asha", status: "Interested" });
    // The link again starts over instead of confusing the chat
    expect(said(await wa(`Hi (Code: ${code})`))).toContain("looking for");
  });

  it("goes quiet after STOP, when a person takes over, and when replies are switched off", async () => {
    await wa(`Hi (Code: ${code})`);
    await wa("", { event: "takeover" });
    expect((await wa("2bhk")).data.replies).toEqual([]);
    expect((await leads())[0]).toMatchObject({ status: "Interested", needsTeam: true });

    const id = (await leads())[0]._id;
    await call(lead.PATCH, "PATCH", { token: owner, params: { id }, body: { botOn: true } });
    expect(said(await wa("2bhk"))).toContain("budget");
    await call(settings, "PATCH", { token: owner, body: { botOn: false } });
    expect((await wa("60 lakh")).data.replies).toEqual([]);
    await call(settings, "PATCH", { token: owner, body: { botOn: true } });
    expect(said(await wa("60 lakh"))).toContain("Flat 102");

    await wa("stop", { event: "stop" });
    expect((await wa("hello")).data.replies).toEqual([]);
    expect((await leads())[0]).toMatchObject({ status: "Not interested", heat: "Cold" });
  });

  it("invites people once, leaving out those who said no, and understands their answer", async () => {
    const sent: any[] = [];
    jest.spyOn(global, "fetch").mockImplementation(async (_url: any, init: any) => {
      sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: "c1", total: 2, skipped: ["919000000003"] }), { status: 200 });
    });
    const people = [{ name: "Asha", phone: "+91 98765 43210" }, { phone: "9000000003" }, { phone: "09876543210" }];
    const body = { requestId: "11111111-1111-4111-8111-111111111111", lang: "hi", message: "नमस्ते {{name}}", recipients: people };
    const first = await call(invite.POST, "POST", { token: owner, body });
    expect(first).toMatchObject({ status: 201, data: { invited: 1, leftOut: 1 } });
    expect(sent[0].recipients).toHaveLength(2);
    expect(sent[0].text).toContain("STOP");
    await call(invite.POST, "POST", { token: owner, body }); // pressed again after a lost connection
    const [l] = await leads();
    expect(l).toMatchObject({ status: "Contacted", name: "Asha", lang: "hi" });
    expect((await LeadEnquiry.findById(l._id).lean() as any).messages).toHaveLength(1);

    expect((await call(invite.POST, "POST", { token: owner, body: { ...body, requestId: body.requestId.replace(/1$/, "2"), recipients: people.slice(0, 1) } })).status).toBe(409);
    expect(said(await wa("1"))).toContain("आप क्या ढूँढ रहे हैं?");
    expect((await call(invite.POST, "POST", { token: stranger, body })).status).toBe(403);
    expect((await call(invite.GET, "GET", { token: owner })).data.en.message).toContain("Green Park, Pune, starting from ₹50 L");
    jest.restoreAllMocks();
  });
});

it("lets only the owner see, change and delete a lead", async () => {
  await wa(`Hi, 2bhk 60 lakh (Code: ${code})`);
  const [{ _id: id }] = await leads();
  expect(await leads(stranger)).toEqual([]);
  for (const [h, m] of [[lead.GET, "GET"], [lead.PATCH, "PATCH"], [lead.DELETE, "DELETE"]] as const)
    expect((await call(h, m, { token: stranger, params: { id }, ...(m === "PATCH" && { body: { notes: "x" } }) })).status).toBe(404);
  expect((await call(lead.GET, "GET", { params: { id } })).status).toBe(401);

  // They can also be chosen when sending flats
  expect((await call(recipients, "GET", { token: owner })).data).toContainEqual({ group: "lead", name: "Asha", phone: "9876543210", detail: "2BHK, Interested" });

  const detail = (await call(lead.GET, "GET", { token: owner, params: { id } })).data;
  expect(detail.matches.map((f: any) => f.number)).toEqual(["102", "101"]);
  expect(detail.lead).toMatchObject({ botOn: true });
  expect(detail.lead.bot ?? detail.lead.key).toBeUndefined();

  const change = (body: any) => call(lead.PATCH, "PATCH", { token: owner, params: { id }, body });
  expect((await change({ status: "Hacked" })).status).toBe(400);
  expect((await change({ status: "Not interested", notes: "Call in June", followUpAt: "2027-06-01" })).data.lead).toMatchObject({ status: "Not interested", heat: "Cold", notes: "Call in June" });
  expect((await call(lead.DELETE, "DELETE", { token: owner, params: { id } })).status).toBe(200);
  expect(await leads()).toEqual([]);
});
