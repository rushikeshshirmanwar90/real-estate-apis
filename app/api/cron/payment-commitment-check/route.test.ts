/* eslint-disable @typescript-eslint/no-explicit-any -- stored documents */
// Step 5, problem 10: the daily check sends each message once, on the right day.
jest.mock("@/lib/db", () => ({ __esModule: true, default: jest.fn(async () => undefined) }));
jest.mock("@/lib/services/orderSiteSync", () => ({ syncAllOrdersWithSite: jest.fn(async () => ({ checked: 0 })) }));
jest.mock("@/lib/services/paymentCommitmentNotifier", () => ({
  sendCommitmentReminder: jest.fn(async () => undefined),
  sendCommitmentDueToday: jest.fn(async () => undefined),
  sendCommitmentOverdue: jest.fn(async () => undefined),
}));

import mongoose, { Types } from "mongoose";
import { NextRequest } from "next/server";
import { GET } from "./route";
import * as notifier from "@/lib/services/paymentCommitmentNotifier";
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import { COMPANY, SITE_A } from "@/lib/testing/materialHarness";

jest.setTimeout(60_000);

const DAY = 86_400_000;
const rows = () => mongoose.connection.collection("paymentcommitments");
const seed = (label: string, inDays: number, extra: Record<string, unknown> = {}) =>
  rows().insertOne({
    clientId: new Types.ObjectId(COMPANY),
    projectId: new Types.ObjectId(SITE_A),
    projectName: "Site A",
    entityType: "material",
    entityId: new Types.ObjectId(),
    entityLabel: label,
    amountDue: 1000,
    totalCost: 1000,
    commitmentDate: new Date(Date.now() + inDays * DAY),
    status: "pending",
    history: [],
    ...extra,
  });
const runCron = async () => {
  const res = await GET(new NextRequest("http://localhost/api/cron/payment-commitment-check", { headers: { authorization: "Bearer cron" } }));
  return { status: res.status, body: await res.json() };
};
const statusOf = async (label: string) => ((await rows().findOne({ entityLabel: label })) as any).status;

beforeAll(async () => {
  process.env.CRON_SECRET = "cron";
  for (const level of ["log", "warn", "error", "info"] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  await startTestDatabase();
});
afterAll(stopTestDatabase);
beforeEach(async () => {
  jest.clearAllMocks();
  await clearTestDatabase();
});

it("due tomorrow gets a reminder, due today gets 'due today', yesterday is overdue, in 3 days gets nothing", async () => {
  await seed("tomorrow", 1);
  await seed("today", 0);
  await seed("yesterday", -1);
  await seed("later", 3);

  const res = await runCron();
  expect(res.status).toBe(200);
  expect(res.body.data).toMatchObject({ remindersSent: 1, dueTodaySent: 1, overdueSent: 1 });
  expect((notifier.sendCommitmentReminder as jest.Mock).mock.calls[0][0].entityLabel).toBe("tomorrow");
  expect((notifier.sendCommitmentDueToday as jest.Mock).mock.calls[0][0].entityLabel).toBe("today");
  expect((notifier.sendCommitmentOverdue as jest.Mock).mock.calls[0][0].entityLabel).toBe("yesterday");
  expect(await statusOf("today")).toBe("reminded");
  expect(await statusOf("later")).toBe("pending");
});

it("a second run the same day sends nothing again", async () => {
  await seed("tomorrow", 1);
  await seed("today", 0);
  await seed("yesterday", -1);
  await runCron();
  jest.clearAllMocks();

  const res = await runCron();
  expect(res.body.data).toMatchObject({ remindersSent: 0, dueTodaySent: 0, overdueSent: 0 });
});

it("a promise reminded 2 days before still gets 'due today' on the day", async () => {
  await seed("today", 0, { status: "reminded", reminderSentAt: new Date(Date.now() - 2 * DAY) });
  const res = await runCron();
  expect(res.body.data).toMatchObject({ remindersSent: 0, dueTodaySent: 1, overdueSent: 0 });
});
