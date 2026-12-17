/* eslint-disable @typescript-eslint/no-explicit-any -- stored documents */
// Group A follow-up (item 2): promise reminders reach only those who may see the amount:
// the owner and admins, and active partners on that site. Never other staff or the contractor.
jest.mock("@/lib/db", () => ({ __esModule: true, default: jest.fn(async () => undefined) }));
jest.mock("@/lib/utils/notificationSender", () => ({
  ...jest.requireActual("@/lib/utils/notificationSender"),
  sendNotificationsToRecipients: jest.fn(async () => undefined),
}));
jest.mock("@/lib/transporter", () => ({ transporter: { sendMail: jest.fn(async () => undefined) } }));
jest.mock("@react-email/components", () => ({ ...jest.requireActual("@react-email/components"), render: jest.fn(async () => "<p>mail</p>") }));

import mongoose, { Types } from "mongoose";
import { sendCommitmentReminder, sendCommitmentOverdue } from "./paymentCommitmentNotifier";
import { sendNotificationsToRecipients } from "@/lib/utils/notificationSender";
import { transporter } from "@/lib/transporter";
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import { COMPANY, SITE_A, SITE_B } from "@/lib/testing/materialHarness";

jest.setTimeout(60_000);

const RAVI = "64b000000000000000000c61"; // contractor
const MEENA = "64b000000000000000000c62"; // plain staff
const ANIL = "64b000000000000000000c63"; // manageContractors
const SUNIL = "64b000000000000000000c64"; // partner on Site A

const commitment = (projectId: string, entityType = "contractor") => ({
  _id: new Types.ObjectId(), clientId: new Types.ObjectId(COMPANY), projectId: new Types.ObjectId(projectId),
  projectName: "Site", entityType, entityId: new Types.ObjectId(), entityLabel: "Ravi — Civil", amountDue: 25000,
  totalCost: 100000, commitmentDate: new Date(), status: "pending", history: [],
}) as any;
const pushedTo = () => ((sendNotificationsToRecipients as jest.Mock).mock.calls[0]?.[0]?.recipients ?? []).map((r: any) => r.userId).sort();
const mailedTo = () => String((transporter.sendMail as jest.Mock).mock.calls[0]?.[0]?.to ?? "").split(", ").filter(Boolean).sort();

beforeAll(async () => {
  for (const level of ["log", "warn", "error", "info"] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  await startTestDatabase();
});
afterAll(stopTestDatabase);
beforeEach(async () => {
  jest.clearAllMocks();
  await clearTestDatabase();
  await mongoose.connection.collection("clients").insertOne({ _id: new Types.ObjectId(COMPANY), name: "Build Co", email: "owner@build.in" });
  await mongoose.connection.collection("staffs").insertMany(
    [RAVI, MEENA, ANIL, SUNIL].map((id) => ({ _id: new Types.ObjectId(id), email: `${id}@build.in`, clients: [{ clientId: COMPANY }] }))
  );
  await mongoose.connection.collection("pushtokens").insertMany([
    { userId: COMPANY, clientId: COMPANY, userType: "admin", token: "t-owner", isActive: true },
    ...[RAVI, MEENA, ANIL, SUNIL].map((id) => ({ userId: id, clientId: COMPANY, userType: "staff", token: `t-${id}`, isActive: true })),
  ]);
  await mongoose.connection.collection("partnerships").insertOne({
    projectId: new Types.ObjectId(SITE_A), clientId: new Types.ObjectId(COMPANY), name: "P", status: "active",
    partners: [{ partnerId: SUNIL, partnerType: "staff", name: "Sunil", email: `${SUNIL}@build.in`, sharePercent: 50, status: "active" }],
  });
});

it("a contract promise on a partnered site: the owner and the partner only", async () => {
  await sendCommitmentReminder(commitment(SITE_A));
  expect(pushedTo()).toEqual([COMPANY, SUNIL].sort());
  expect(mailedTo()).toEqual(["owner@build.in", `${SUNIL}@build.in`].sort());
});

it("a material promise on a site without partners: the owner only", async () => {
  await sendCommitmentOverdue(commitment(SITE_B, "material"));
  expect(pushedTo()).toEqual([COMPANY]);
  expect(mailedTo()).toEqual(["owner@build.in"]);
});
