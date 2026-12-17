// The nightly money check route: needs the cron secret; emails only when bills differ.
jest.mock("@/lib/db", () => ({ __esModule: true, default: async () => undefined }));
const sendMail = jest.fn(async () => undefined);
jest.mock("@/lib/transporter", () => ({ transporter: { sendMail: (...a: unknown[]) => (sendMail as (...x: unknown[]) => unknown)(...a) } }));

import mongoose, { Types } from "mongoose";
import { NextRequest } from "next/server";
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import { GET } from "./route";

const req = (secret?: string) =>
  new NextRequest("http://localhost/api/cron/money-check", { headers: secret ? { authorization: `Bearer ${secret}` } : {} });

beforeAll(startTestDatabase, 120000);
afterAll(stopTestDatabase);
beforeEach(async () => {
  await clearTestDatabase();
  sendMail.mockClear();
  process.env.CRON_SECRET = "s3cret";
  process.env.SUPER_ADMIN_EMAIL = "owner@example.com";
});

it("refuses a call without the cron secret", async () => {
  expect((await GET(req())).status).toBe(401);
  expect((await GET(req("wrong"))).status).toBe(401);
});

it("sends nothing when every bill agrees with its payments", async () => {
  const res = await GET(req("s3cret"));
  expect(res.status).toBe(200);
  expect(sendMail).not.toHaveBeenCalled();
});

it("emails the owner when a bill's paid has no payments behind it", async () => {
  const id = () => new Types.ObjectId();
  await mongoose.connection
    .collection("bills")
    .insertOne({ clientId: id(), projectId: id(), payeeId: id(), kind: "material", items: [], total: 1000, discount: 0, held: 0, paid: 500, status: "open", billDate: new Date() });
  const res = await GET(req("s3cret"));
  expect(res.status).toBe(200);
  expect(sendMail).toHaveBeenCalledTimes(1);
  const mail = (sendMail.mock.calls[0] as unknown as [{ to: string; text: string }])[0];
  expect(mail.to).toBe("owner@example.com");
  expect(mail.text).toContain("paid 5");
});
