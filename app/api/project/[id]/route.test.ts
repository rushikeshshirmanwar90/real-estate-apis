/* eslint-disable @typescript-eslint/no-explicit-any -- in-memory Mongo mocks */
// PUT /api/project/[id]: a project can't be moved to another company, and its id
// and timestamps can't be overwritten. Session checks are real; data is in memory.

const mockLogins: Record<string, any> = {};

jest.mock("@/lib/redis", () => ({ client: null, safeRedisOperation: async (_op: unknown, fallback: unknown) => fallback }));
jest.mock("@/lib/db", () => ({ __esModule: true, default: jest.fn(async () => undefined) }));
jest.mock("@/lib/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock("@/lib/utils/activity-logger", () => ({ logActivity: jest.fn(async () => undefined), extractUserInfo: jest.fn(() => null) }));
jest.mock("@/lib/utils/redis-helpers", () => ({ safeRedisDelCache: jest.fn(async () => undefined), safeRedisKeysCache: jest.fn(async () => []) }));
jest.mock("@/lib/models/Xsite/LoginUsers", () => {
  const q = (v: unknown) => {
    const r: any = { select: () => r, lean: async () => (v ? JSON.parse(JSON.stringify(v)) : null) };
    return r;
  };
  return { LoginUser: { findById: (id: string) => q(mockLogins[id] ?? null) } };
});
const memory = (path: string, name: string) =>
  jest.mock(path, () => {
    const { memoryCollection } = jest.requireActual("@/lib/testing/memoryMongo");
    return { [name]: memoryCollection() };
  });
memory("@/lib/models/users/Admin", "Admin");
memory("@/lib/models/users/Staff", "Staff");
memory("@/lib/models/super-admin/Client", "Client");
memory("@/lib/models/Project", "Projects");

import { NextRequest } from "next/server";
import { signUserToken } from "@/lib/auth/session";
import { Admin } from "@/lib/models/users/Admin";
import { Client } from "@/lib/models/super-admin/Client";
import { Projects } from "@/lib/models/Project";
import { PUT } from "./route";

const COMPANY = "64b000000000000000000a01";
const OTHER_COMPANY = "64b000000000000000000a02";
const PROJECT = "64b000000000000000000b01";
const OWNER = "64b000000000000000000001";

const put = async (body: Record<string, unknown>) => {
  const res = await PUT(
    new NextRequest(`http://localhost/api/project/${PROJECT}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${signUserToken({ _id: OWNER, tokenVersion: 0 })}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: PROJECT }) }
  );
  return { status: res.status, body: (await res.json()) as any };
};
const project = () => (Projects as any).docs.find((p: any) => p._id === PROJECT);

beforeEach(() => {
  process.env.JWT_SECRET = "test-jwt-secret";
  [Admin, Client, Projects].forEach((c: any) => c.reset());
  mockLogins[OWNER] = { _id: OWNER, email: "owner@build.in", userType: "admin", tokenVersion: 0 };
  (Admin as any).insert({ _id: "64b000000000000000000a11", email: "owner@build.in", clientId: COMPANY });
  (Client as any).insert({ _id: COMPANY, name: "Patil Constructions" });
  (Projects as any).insert({ _id: PROJECT, name: "Shivai Heights", clientId: COMPANY, createdAt: "2026-01-01T00:00:00.000Z" });
});

it("updates ordinary fields, and accepts the project's own clientId", async () => {
  const res = await put({ name: "Shivai Heights II", clientId: COMPANY, latitude: 19.1, longitude: 77.3 });
  expect(res.status).toBe(200);
  expect(project()).toMatchObject({ name: "Shivai Heights II", clientId: COMPANY, latitude: 19.1 });
});

it("refuses to move the project to another company", async () => {
  const res = await put({ name: "Taken", clientId: OTHER_COMPANY });
  expect(res.status).toBe(403);
  expect(project()).toMatchObject({ name: "Shivai Heights", clientId: COMPANY });
});

it("ignores the id, timestamps and operator keys", async () => {
  const res = await put({ name: "Renamed", _id: "64b000000000000000000b99", createdAt: "2020-01-01", $where: "1", "address.city": "X" });
  expect(res.status).toBe(200);
  expect(project()).toMatchObject({ _id: PROJECT, name: "Renamed", createdAt: "2026-01-01T00:00:00.000Z" });
  expect(project()).not.toHaveProperty("$where");
  expect((await put({ _id: "64b000000000000000000b99" })).status).toBe(400);
});
