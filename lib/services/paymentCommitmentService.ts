import connect from "@/lib/db";
import { PaymentCommitment, PaymentCommitmentDoc, ResolvedReason } from "@/lib/models/Xsite/PaymentCommitment";
import { Types } from "mongoose";

export interface UpsertCommitmentInput {
  clientId: string | Types.ObjectId;
  projectId: string | Types.ObjectId;
  projectName: string;
  entityType: "material" | "contractor";
  entityId: string | Types.ObjectId;
  entityLabel: string;
  vendorName?: string;
  amountDue: number;
  totalCost: number;
  commitmentDate: Date | string;
  createdBy?: { userId?: string; fullName?: string; userType?: string };
}

// Payments are tracked in IST; comparing calendar dates in that zone keeps
// "2 days before" and "overdue" stable whatever the server's own time zone.
const TIME_ZONE = "Asia/Kolkata";

const toDateOnlyUTC = (date: Date): number => {
  const dateOnly = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
  return Date.parse(`${dateOnly}T00:00:00Z`);
};

/** Whole days from `now` to the promised date, by the calendar in India */
export const daysUntil = (commitmentDate: Date, now: Date): number =>
  Math.round((toDateOnlyUTC(new Date(commitmentDate)) - toDateOnlyUTC(now)) / 86_400_000);

export type CommitmentStep = "reminder" | "due_today" | "overdue";

/**
 * What the daily check sends for an open promise, if anything (Step 5): one
 * reminder when 2 days or less are left, "due today" on the day, and overdue
 * only from the next day. Each goes once per promised date.
 */
export const commitmentStep = (
  c: Pick<PaymentCommitmentDoc, "commitmentDate" | "reminderSentAt" | "overdueNotifiedAt" | "dueTodaySentAt">,
  now: Date
): CommitmentStep | null => {
  const days = daysUntil(c.commitmentDate, now);
  if (days < 0) return c.overdueNotifiedAt ? null : "overdue";
  if (days === 0) return c.dueTodaySentAt ? null : "due_today";
  if (days <= 2) return c.reminderSentAt ? null : "reminder";
  return null;
};

const isDuplicateKey = (error: unknown) => (error as { code?: number } | null)?.code === 11000;

/**
 * Create the promise for an entity, or update its one row (Step 5):
 * - same date, still open: only the amounts change; sent reminders stay sent.
 * - new date: the old date goes to `history` and the reminders start again.
 * - settled before (repeat credit): it is opened again with the new date,
 *   instead of a second row that the unique index would refuse.
 * Each write checks the row still has the values read; on a change it reads again.
 */
export const upsertCommitment = async (
  input: UpsertCommitmentInput
): Promise<PaymentCommitmentDoc> => {
  await connect();
  const newDate = new Date(input.commitmentDate);

  for (let attempt = 0; attempt < 5; attempt++) {
    const existing = (await PaymentCommitment.findOne({
      entityType: input.entityType,
      entityId: input.entityId,
    }).lean()) as PaymentCommitmentDoc | null;

    if (!existing) {
      try {
        const created = await PaymentCommitment.create({
          clientId: input.clientId,
          projectId: input.projectId,
          projectName: input.projectName,
          entityType: input.entityType,
          entityId: input.entityId,
          entityLabel: input.entityLabel,
          vendorName: input.vendorName,
          amountDue: input.amountDue,
          totalCost: input.totalCost,
          commitmentDate: newDate,
          status: "pending",
          createdBy: input.createdBy,
        });
        return created.toObject();
      } catch (error) {
        if (isDuplicateKey(error)) continue; // made at the same moment: update that one
        throw error;
      }
    }

    const amounts = {
      amountDue: input.amountDue,
      totalCost: input.totalCost,
      ...(input.vendorName ? { vendorName: input.vendorName } : {}),
    };
    const sameDate = toDateOnlyUTC(new Date(existing.commitmentDate)) === toDateOnlyUTC(newDate);
    const unchanged = { _id: existing._id, status: existing.status, commitmentDate: existing.commitmentDate };

    const update =
      existing.status !== "resolved" && sameDate
        ? { $set: amounts }
        : {
            $set: {
              ...amounts,
              projectName: input.projectName,
              entityLabel: input.entityLabel,
              commitmentDate: newDate,
              status: "pending",
              reminderSentAt: null,
              dueTodaySentAt: null,
              overdueNotifiedAt: null,
              resolvedAt: null,
            },
            $unset: { resolvedReason: "" },
            $push: {
              history: { commitmentDate: existing.commitmentDate, amountDueAtTime: existing.amountDue, missedAt: new Date() },
            },
          };
    const saved = await PaymentCommitment.findOneAndUpdate(unchanged, update, { new: true }).lean();
    if (saved) return saved as unknown as PaymentCommitmentDoc;
  }
  throw new Error("The payment promise changed several times while saving. Please try again.");
};

/**
 * The "missed it, here's the next date" flow. Pushes the superseded date
 * into history and re-arms the reminder/overdue cycle for the new date.
 */
export const recommitCommitment = async (
  commitmentId: string,
  newCommitmentDate: Date | string
): Promise<PaymentCommitmentDoc | null> => {
  await connect();

  const commitment = await PaymentCommitment.findById(commitmentId);
  if (!commitment) return null;

  commitment.history.push({
    commitmentDate: commitment.commitmentDate,
    amountDueAtTime: commitment.amountDue,
    missedAt: new Date(),
  });
  commitment.commitmentDate = new Date(newCommitmentDate);
  commitment.status = "pending";
  commitment.reminderSentAt = null;
  commitment.dueTodaySentAt = null;
  commitment.overdueNotifiedAt = null;
  commitment.resolvedAt = null;
  commitment.resolvedReason = undefined;

  await commitment.save();
  return commitment.toObject();
};

/**
 * Silently resolves a commitment (no notification — only the cron notifies).
 * Called from the payment-recording routes the moment a balance hits zero.
 */
export const autoResolveCommitment = async (
  entityType: "material" | "contractor",
  entityId: string | Types.ObjectId,
  resolvedReason: ResolvedReason = "paid_full"
): Promise<void> => resolveCommitments(entityType, [entityId], resolvedReason);

/**
 * Closes the open promises of several entities at once: a deleted batch or
 * contract, or the batches of a shop order that is now fully paid (Step 5).
 */
export const resolveCommitments = async (
  entityType: "material" | "contractor",
  entityIds: (string | Types.ObjectId)[],
  resolvedReason: ResolvedReason
): Promise<void> => {
  const ids = entityIds.map(String).filter((id) => Types.ObjectId.isValid(id));
  if (ids.length === 0) return;
  await connect();

  await PaymentCommitment.updateMany(
    { entityType, entityId: { $in: ids.map((id) => new Types.ObjectId(id)) }, status: { $ne: "resolved" } },
    { $set: { status: "resolved", resolvedAt: new Date(), resolvedReason } }
  );
};

/**
 * Resolve a commitment by its own id (manual write-off from the app).
 */
export const resolveCommitmentById = async (
  commitmentId: string
): Promise<PaymentCommitmentDoc | null> => {
  await connect();

  const commitment = await PaymentCommitment.findByIdAndUpdate(
    commitmentId,
    { $set: { status: "resolved", resolvedAt: new Date(), resolvedReason: "manually_cleared" } },
    { new: true }
  );
  return commitment ? commitment.toObject() : null;
};

/**
 * Refreshes amountDue/totalCost on an existing, unresolved commitment for an
 * entity — a no-op if none exists. Used where the caller has a new balance
 * but no new commitmentDate to record (e.g. a plain payment top-up), so it
 * must never create a commitment that would need a date it doesn't have.
 */
export const refreshCommitmentAmountIfActive = async (
  entityType: "material" | "contractor",
  entityId: string | Types.ObjectId,
  amountDue: number,
  totalCost: number
): Promise<void> => {
  await connect();

  await PaymentCommitment.updateOne(
    { entityType, entityId, status: { $ne: "resolved" } },
    { $set: { amountDue, totalCost } }
  );
};

/**
 * Batch lookup for GET listings — one query per screen load, keyed by
 * entityId so the caller can attach `commitment` to each row.
 */
export const findActiveCommitments = async (
  entityType: "material" | "contractor",
  entityIds: (string | Types.ObjectId)[]
): Promise<Map<string, PaymentCommitmentDoc>> => {
  await connect();

  if (entityIds.length === 0) return new Map();

  const rows = await PaymentCommitment.find({
    entityType,
    entityId: { $in: entityIds },
    status: { $ne: "resolved" },
  }).lean();

  const map = new Map<string, PaymentCommitmentDoc>();
  rows.forEach((row: any) => {
    map.set(String(row.entityId), row as PaymentCommitmentDoc);
  });
  return map;
};

