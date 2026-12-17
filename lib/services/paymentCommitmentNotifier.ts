import { render } from "@react-email/components";
import connect from "@/lib/db";
import { Client } from "@/lib/models/super-admin/Client";
import { Staff } from "@/lib/models/users/Staff";
import { transporter } from "@/lib/transporter";
import { PaymentCommitmentEmail } from "@/components/mail/PaymentCommitmentEmail";
import {
  resolveRecipientsFromDB,
  sendNotificationsToRecipients,
} from "@/lib/utils/notificationSender";
import { getActiveStaffPartnersForProject } from "@/lib/services/partnershipService";
import { PaymentCommitmentDoc } from "@/lib/models/Xsite/PaymentCommitment";
import { logger } from "@/lib/utils/logger";
import { daysUntil } from "@/lib/services/paymentCommitmentService";

const formatAmount = (amount: number) =>
  `₹${amount.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

const formatDate = (date: Date) =>
  new Date(date).toLocaleDateString("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });

/**
 * Sends both the push notification and the email for one commitment event.
 * Recipients are always "admins of this client" — resolved via the existing
 * resolveRecipientsFromDB, which already handles the admin push-token /
 * Client._id keying quirk. Called only from the daily cron; the
 * payment-recording routes resolve commitments silently.
 */
const notify = async (
  commitment: PaymentCommitmentDoc,
  kind: "reminder" | "overdue",
  dueLabel = "due in 2 days"
): Promise<void> => {
  await connect();

  const clientId = String(commitment.clientId);
  const commitmentDateLabel = formatDate(commitment.commitmentDate);
  const who = commitment.vendorName
    ? `${commitment.entityLabel} (${commitment.vendorName})`
    : commitment.entityLabel;

  const title =
    kind === "overdue" ? "Payment overdue — action needed" : `Payment ${dueLabel}`;
  const body =
    kind === "overdue"
      ? `${formatAmount(commitment.amountDue)} to ${who} was due ${commitmentDateLabel} and is still unpaid. Tap to set a new date.`
      : `${formatAmount(commitment.amountDue)} owed to ${who} for ${commitment.projectName} is due on ${commitmentDateLabel}.`;

  const projectId = String(commitment.projectId);

  // ── Push ────────────────────────────────────────────────────────────────
  try {
    const recipients = await resolveRecipientsFromDB(clientId, projectId);
    if (recipients.length === 0) {
      logger.info(`No admin or partner push tokens for client ${clientId}, project ${projectId} — skipping push`);
    } else {
      await sendNotificationsToRecipients({
        title,
        body,
        category: "payment_commitment",
        action: kind,
        data: {
          category: "payment_commitment",
          action: kind,
          entityType: commitment.entityType,
          entityId: String(commitment.entityId),
          commitmentId: String(commitment._id),
          projectId: String(commitment.projectId),
          clientId,
          projectName: commitment.projectName,
          entityLabel: commitment.entityLabel,
          amountDue: commitment.amountDue,
        },
        recipients,
      });
    }
  } catch (error) {
    logger.error(`Failed to send commitment push for ${commitment._id}:`, error);
  }

  // ── Email ───────────────────────────────────────────────────────────────
  try {
    const [client, partnerEntries] = await Promise.all([
      Client.findById(clientId).select("email name"),
      getActiveStaffPartnersForProject(projectId),
    ]);

    const emailSet = new Set<string>();
    if (client?.email) emailSet.add(String(client.email).trim());

    const missingEmailPartnerIds: string[] = [];
    for (const partner of partnerEntries) {
      if (partner.email) {
        emailSet.add(String(partner.email).trim());
      } else if (partner.partnerId) {
        missingEmailPartnerIds.push(partner.partnerId);
      }
    }

    if (missingEmailPartnerIds.length > 0) {
      const partnerStaffDocs = await Staff.find({
        _id: { $in: missingEmailPartnerIds },
      })
        .select("email")
        .lean<{ email?: string }[]>();
      for (const s of partnerStaffDocs) {
        if (s?.email) emailSet.add(String(s.email).trim());
      }
    }

    const toEmails = Array.from(emailSet).filter(Boolean);
    if (toEmails.length === 0) {
      logger.info(`No email on file for client ${clientId} or partners — skipping mail`);
      return;
    }

    const html = await render(
      PaymentCommitmentEmail({
        type: kind,
        heading: kind === "overdue" ? undefined : `Payment ${dueLabel}`,
        projectName: commitment.projectName,
        entityLabel: commitment.entityLabel,
        vendorName: commitment.vendorName,
        amountDue: commitment.amountDue,
        commitmentDateLabel,
      })
    );

    await transporter.sendMail({
      from: `"Xsite" <${process.env.SMTP_USER}>`,
      to: toEmails.join(", "),
      subject: title,
      html,
    });
  } catch (error) {
    logger.error(`Failed to send commitment email for ${commitment._id}:`, error);
  }
};

/** Sent once when 2 days or less are left (Step 5): "in 2 days" or "tomorrow" */
export const sendCommitmentReminder = (commitment: PaymentCommitmentDoc, now = new Date()) =>
  notify(commitment, "reminder", daysUntil(commitment.commitmentDate, now) === 1 ? "due tomorrow" : "due in 2 days");

/** Sent on the promised day. Old apps know only "reminder" and "overdue", so it goes as a reminder. */
export const sendCommitmentDueToday = (commitment: PaymentCommitmentDoc) =>
  notify(commitment, "reminder", "due today");

export const sendCommitmentOverdue = (commitment: PaymentCommitmentDoc) =>
  notify(commitment, "overdue");
