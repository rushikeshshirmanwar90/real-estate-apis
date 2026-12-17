/* eslint-disable @typescript-eslint/no-explicit-any -- stored documents */
// Step 5: promise dates and reminders (problems 9 to 11).
jest.mock("@/lib/db", () => ({ __esModule: true, default: jest.fn(async () => undefined) }));

import mongoose from "mongoose";
import {
  autoResolveCommitment,
  commitmentStep,
  daysUntil,
  resolveCommitments,
  upsertCommitment,
} from "./paymentCommitmentService";
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import { COMPANY, SITE_A } from "@/lib/testing/materialHarness";

jest.setTimeout(60_000);

const BATCH = "64b000000000000000000e71";
const promise = (commitmentDate: string, amountDue = 5000) =>
  upsertCommitment({
    clientId: COMPANY,
    projectId: SITE_A,
    projectName: "Site A",
    entityType: "material",
    entityId: BATCH,
    entityLabel: "Cement",
    amountDue,
    totalCost: 10000,
    commitmentDate,
  });
const readAll = () => mongoose.connection.collection("paymentcommitments").find({}).toArray();

beforeAll(startTestDatabase);
afterAll(stopTestDatabase);
beforeEach(clearTestDatabase);

describe("a new promise date (problem 9)", () => {
  it("replaces the old date, and the old one goes to history", async () => {
    await promise("2026-12-20");
    await promise("2026-12-28", 4000);
    const rows = await readAll();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ commitmentDate: new Date("2026-12-28"), amountDue: 4000, status: "pending" });
    expect(rows[0].history.map((h: any) => h.commitmentDate)).toEqual([new Date("2026-12-20")]);
  });

  it("the same date again only changes the amount, and keeps a sent reminder", async () => {
    await promise("2026-12-20");
    await mongoose.connection.collection("paymentcommitments").updateOne({}, { $set: { status: "reminded", reminderSentAt: new Date() } });
    await promise("2026-12-20", 3000);
    const [row]: any[] = await readAll();
    expect(row).toMatchObject({ amountDue: 3000, status: "reminded", history: [] });
    expect(row.reminderSentAt).toBeInstanceOf(Date);
  });

  it("a new date starts the reminders again", async () => {
    await promise("2026-12-20");
    await mongoose.connection.collection("paymentcommitments").updateOne(
      {},
      { $set: { status: "overdue", reminderSentAt: new Date(), overdueNotifiedAt: new Date(), dueTodaySentAt: new Date() } }
    );
    await promise("2026-12-30");
    const [row]: any[] = await readAll();
    expect(row).toMatchObject({ status: "pending", reminderSentAt: null, overdueNotifiedAt: null, dueTodaySentAt: null });
  });
});

describe("repeat credit (problem 9)", () => {
  it("opens the settled promise again instead of failing on a second one", async () => {
    await promise("2026-12-20");
    await autoResolveCommitment("material", BATCH, "paid_full");
    const again = await promise("2027-01-05", 2500);
    const rows = await readAll();
    expect(rows).toHaveLength(1);
    expect(String(again._id)).toBe(String(rows[0]._id));
    expect(rows[0]).toMatchObject({
      status: "pending",
      amountDue: 2500,
      commitmentDate: new Date("2027-01-05"),
      resolvedAt: null,
      reminderSentAt: null,
      overdueNotifiedAt: null,
    });
    expect(rows[0].resolvedReason).toBeUndefined();
    expect(rows[0].history.map((h: any) => h.commitmentDate)).toEqual([new Date("2026-12-20")]);
  });

  it("two promises for a new batch at the same moment give one row", async () => {
    await Promise.all([promise("2026-12-20"), promise("2026-12-20")]);
    expect(await readAll()).toHaveLength(1);
  });
});

describe("when to remind (problem 10)", () => {
  // 09:00 in India on 17 Dec 2026
  const now = new Date("2026-12-17T03:30:00Z");
  const open = (date: string, sent: Record<string, Date | null> = {}) =>
    ({ commitmentDate: new Date(date), reminderSentAt: null, overdueNotifiedAt: null, dueTodaySentAt: null, ...sent }) as any;

  it("counts days in India time", () => {
    expect(daysUntil(new Date("2026-12-17T20:00:00Z"), now)).toBe(1); // 18 Dec, 01:30 in India
    expect(daysUntil(new Date("2026-12-17"), now)).toBe(0);
  });

  it.each([
    ["in 3 days", "2026-12-20", null],
    ["in 2 days", "2026-12-19", "reminder"],
    ["tomorrow", "2026-12-18", "reminder"],
    ["today", "2026-12-17", "due_today"],
    ["yesterday", "2026-12-16", "overdue"],
  ])("a payment due %s (%s) gets %s", (_label, date, step) => {
    expect(commitmentStep(open(date), now)).toBe(step);
  });

  it("each message goes once", () => {
    expect(commitmentStep(open("2026-12-18", { reminderSentAt: now }), now)).toBeNull();
    expect(commitmentStep(open("2026-12-17", { reminderSentAt: now }), now)).toBe("due_today");
    expect(commitmentStep(open("2026-12-17", { dueTodaySentAt: now }), now)).toBeNull();
    expect(commitmentStep(open("2026-12-16", { dueTodaySentAt: now }), now)).toBe("overdue");
    expect(commitmentStep(open("2026-12-10", { overdueNotifiedAt: now }), now)).toBeNull();
  });
});

describe("closing promises (problem 11)", () => {
  it("resolveCommitments closes only the open promises of those ids, with the reason", async () => {
    await promise("2026-12-20");
    await resolveCommitments("material", [BATCH, "64b000000000000000000e72"], "deleted");
    const [row]: any[] = await readAll();
    expect(row).toMatchObject({ status: "resolved", resolvedReason: "deleted" });
  });
});
