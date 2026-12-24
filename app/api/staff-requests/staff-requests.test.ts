/* eslint-disable @typescript-eslint/no-explicit-any -- route answers */
// Adding staff: search, request, then the staff member accepts. Nobody joins without accepting.
jest.mock("@/lib/db", () => ({ __esModule: true, default: jest.fn(async () => undefined) }));
jest.mock("@/lib/utils/redis-helpers", () => jest.requireActual("@/lib/testing/materialHarness").fakeRedisHelpers);
jest.mock("@/lib/services/pushNotificationService", () => ({
  PushNotificationService: { sendToUsers: jest.fn(async () => undefined), sendToClientAdmins: jest.fn(async () => undefined) },
}));
const mockSession = { current: null as any };
jest.mock("@/lib/auth/session", () => ({
  ...jest.requireActual("@/lib/auth/session"),
  getSession: jest.fn(async () => mockSession.current),
}));
jest.mock("@/lib/auth", () => ({
  ...jest.requireActual("@/lib/auth"),
  checkValidClient: jest.fn(async () => mockSession.current),
}));

import { GET as list, POST as send } from "./route";
import { PATCH as answer } from "./[id]/route";
import { GET as search } from "./search/route";
import { POST as assignClient } from "../users/staff/assign-client/route";
import { Client } from "@/lib/models/super-admin/Client";
import { Staff } from "@/lib/models/users/Staff";
import { PushNotificationService } from "@/lib/services/pushNotificationService";
import { COMPANY, cacheStore, call, ownerSession } from "@/lib/testing/materialHarness";
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import { resetMemoryRateLimits } from "@/lib/utils/rateLimit";

jest.setTimeout(60_000);

const OTHER = "64b000000000000000000a02";
const ASHA = "64b000000000000000000d01";
const RAVI = "64b000000000000000000d02";
const otherOwner = { ...ownerSession, loginUserId: "64b000000000000000000c02", clientIds: [OTHER] };
const staffLogin = (id: string, clientIds: string[] = []) => ({ ...ownerSession, userType: "staff", userId: id, role: "supervisor", clientIds });

const as = (s: unknown) => (mockSession.current = s);
const find = (q: string) => call(search, "GET", `/api/staff-requests/search?q=${encodeURIComponent(q)}`);
const ask = (staffId = ASHA) => call(send, "POST", "/api/staff-requests", { staffId });
const act = (id: string, action: string) => call(answer, "PATCH", `/api/staff-requests/${id}`, { action }, { params: Promise.resolve({ id }) });
const mine = async () => (await call(list, "GET", "/api/staff-requests")).body.data as any[];
const companiesOf = async (id = ASHA) => ((await Staff.findById(id).lean()) as any).clients.map((c: any) => c.clientId);
const teamOf = async (id = COMPANY) => ((await Client.findById(id).lean()) as any).staffs;

beforeAll(async () => {
  for (const level of ["log", "warn", "error", "info"] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  await startTestDatabase();
});
afterAll(stopTestDatabase);
beforeEach(async () => {
  await clearTestDatabase();
  resetMemoryRateLimits();
  cacheStore.clear();
  jest.mocked(PushNotificationService.sendToUsers).mockClear();
  jest.mocked(PushNotificationService.sendToClientAdmins).mockClear();
  const place = { password: "x", city: "Pune", state: "MH", address: "Baner" };
  await Client.create([
    { _id: COMPANY, name: "Build Co", phoneNumber: 9000000001, email: "owner@build.in", ...place },
    { _id: OTHER, name: "Other Co", phoneNumber: 9000000002, email: "owner@other.in", ...place },
  ]);
  await Staff.create([
    { _id: ASHA, firstName: "Asha", lastName: "Patil", phoneNumber: "+91 98765 43210", email: "asha@x.in", role: "supervisor" },
    { _id: RAVI, firstName: "Ravi", lastName: "Patil", phoneNumber: "9123456789", email: "ravi@x.in", role: "manager", clients: [{ clientId: OTHER, clientName: "Other Co" }] },
  ]);
  as(ownerSession);
});

it("finds staff by contact number however it was typed, and by name in any order", async () => {
  for (const q of ["9876543210", "+91 98765-43210", "as", "asha", "Patil ash"]) {
    expect((await find(q)).body.data.map((s: any) => s._id)).toEqual([ASHA]);
  }
  expect((await find("patil")).body.data).toHaveLength(2);
  expect((await find("(((")).body.data).toEqual([]);
});

it("needs a full number or two letters, and never shows an email or full number", async () => {
  for (const q of ["", "a", "98765"]) expect((await find(q)).status).toBe(400);
  const [asha] = (await find("asha")).body.data;
  expect(asha).toEqual({ _id: ASHA, name: "Asha Patil", role: "supervisor", phone: "••••••3210", state: "none" });
});

it("adds the staff member only after they accept", async () => {
  cacheStore.set(`clients:${COMPANY}:staff`, "[]");
  const sent = await ask();
  expect(sent.status).toBe(201);
  expect(PushNotificationService.sendToUsers).toHaveBeenCalledWith([ASHA], expect.any(String), expect.stringContaining("Build Co"), expect.anything(), expect.anything());
  expect(await companiesOf()).toEqual([]);
  expect((await find("asha")).body.data[0].state).toBe("pending");
  expect((await mine())[0]).toMatchObject({ status: "pending", staff: { name: "Asha Patil" } });

  as(staffLogin(ASHA));
  const [request] = await mine();
  expect(request.company).toEqual({ name: "Build Co", city: "Pune" });
  expect((await act(request._id, "accept")).status).toBe(200);
  expect(await companiesOf()).toEqual([COMPANY]);
  expect([...(await teamOf())]).toEqual([ASHA]);
  expect(cacheStore.has(`clients:${COMPANY}:staff`)).toBe(false);
  expect(PushNotificationService.sendToClientAdmins).toHaveBeenCalledTimes(1);
  expect(await mine()).toEqual([]);
  expect((await act(request._id, "accept")).status).toBe(409);

  as(ownerSession);
  expect((await find("asha")).body.data[0].state).toBe("member");
  expect((await ask()).status).toBe(409);
});

it("keeps the staff member's other companies when they accept", async () => {
  const id = (await ask(RAVI)).body.data._id;
  as(staffLogin(RAVI, [OTHER]));
  await act(id, "accept");
  expect(await companiesOf(RAVI)).toEqual([OTHER, COMPANY]);
});

it("lets the staff member decline, and the company ask again but not endlessly", async () => {
  const id = (await ask()).body.data._id;
  as(staffLogin(ASHA));
  expect((await act(id, "decline")).status).toBe(200);
  expect(await companiesOf()).toEqual([]);
  as(ownerSession);
  expect((await mine()).map((r) => r.status)).toEqual(["declined"]);
  const again = (await ask()).body.data._id;
  expect((await mine()).map((r) => r.status)).toEqual(["pending"]);
  await act(again, "cancel");
  expect((await ask()).status).toBe(201);
  expect((await ask()).status).toBe(429);
});

it("keeps one open request when two are sent at once", async () => {
  const both = await Promise.all([ask(), ask()]);
  expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
});

it("a cancelled request can't be accepted", async () => {
  const id = (await ask()).body.data._id;
  expect((await act(id, "cancel")).status).toBe(200);
  as(staffLogin(ASHA));
  expect((await act(id, "accept")).status).toBe(409);
  expect(await companiesOf()).toEqual([]);
});

it("only the right people can answer, cancel, search or send", async () => {
  const id = (await ask()).body.data._id;
  expect((await act(id, "accept")).status).toBe(403);
  as(staffLogin(RAVI, [OTHER]));
  expect((await act(id, "accept")).status).toBe(409);
  expect((await act(id, "cancel")).status).toBe(403);
  expect((await find("asha")).status).toBe(403);
  expect((await ask()).status).toBe(403);
  as(otherOwner);
  expect((await act(id, "cancel")).status).toBe(409);
  expect(await mine()).toEqual([]);
  expect(await companiesOf()).toEqual([]);
});

it("reopens the request if adding them fails", async () => {
  const id = (await ask()).body.data._id;
  as(staffLogin(ASHA));
  const broken = jest.spyOn(Staff, "updateOne").mockRejectedValueOnce(new Error("db down") as never);
  expect((await act(id, "accept")).status).toBe(500);
  broken.mockRestore();
  expect(await mine()).toHaveLength(1);
  expect((await act(id, "accept")).status).toBe(200);
});

it("the old scan route can't add someone without their yes", async () => {
  const res = await call(assignClient, "POST", "/api/users/staff/assign-client", { staffId: ASHA, clientIds: [COMPANY] });
  expect(res.status).toBe(403);
  expect(await companiesOf()).toEqual([]);
});
