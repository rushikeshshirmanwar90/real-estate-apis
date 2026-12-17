// Push messages for work bills and contractor payments (payments plan, Steps 17 and 18).
// Never throws: a message that can't be sent must not undo a saved bill or payment.
import { getProjectAdmins } from "@/lib/services/notificationService";
import { PushNotificationService } from "@/lib/services/pushNotificationService";

const send = async (userIds: string[], title: string, body: string, projectId: unknown, route: string) => {
  try {
    const ids = [...new Set(userIds.filter(Boolean))];
    if (ids.length === 0) return;
    await PushNotificationService.sendToUsers(ids, title, body, { projectId: String(projectId), category: "contractor", action: "contractor_bill", route }, { sound: "default", priority: "high", ttl: 3600 });
  } catch (error) {
    console.error("Contractor notification failed (ignored):", error);
  }
};

const rupees = (paise: number) => `₹${(paise / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

/** The owner and the admins of the site: a contractor sent a work bill */
export async function notifyBillSent(input: { projectId: unknown; contractorName: string; total: number }) {
  try {
    const admins = await getProjectAdmins(String(input.projectId));
    await send(admins.map((a) => a._id), "Work bill to approve", `${input.contractorName} sent a work bill of ${rupees(input.total)}.`, input.projectId, "/contractor");
  } catch (error) {
    console.error("Contractor notification failed (ignored):", error);
  }
}

/** The contractor: his bill was approved or rejected, or a payment was recorded */
export async function notifyContractor(input: { projectId: unknown; staffId: unknown; title: string; body: string }) {
  await send([String(input.staffId)], input.title, input.body, input.projectId, "/labor");
}

export const approvedMessage = (total: number, corrected: boolean) =>
  `Your work bill was approved for ${rupees(total)}${corrected ? " (the quantity was corrected)" : ""}.`;
export const paymentMessage = (rupeeAmount: number) => `A payment of ${rupees(Math.round(rupeeAmount * 100))} was recorded for you.`;
