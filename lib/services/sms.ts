import { logger } from "@/lib/utils/logger";

// Sending SMS through MSG91 "Flow" (a DLT-approved template), used for supplier
// invites (Xsite-Vendor-Plan.md step 14).
//
// Env:
//   MSG91_AUTH_KEY              MSG91 auth key
//   MSG91_INVITE_TEMPLATE_ID    Flow / template id of the supplier invite. The
//                               template's variables are ##builder## and ##link##.
//
// When either is missing SMS is switched off: sendSms returns { sent: false,
// reason: "not_configured" } and callers fall back to email.

const MSG91_FLOW_URL = "https://control.msg91.com/api/v5/flow";
const TIMEOUT_MS = 10_000;

export type SmsTemplate = "supplierInvite";

const templateId = (template: SmsTemplate): string | undefined =>
  ({ supplierInvite: process.env.MSG91_INVITE_TEMPLATE_ID })[template];

export const smsConfigured = (template: SmsTemplate): boolean => !!process.env.MSG91_AUTH_KEY && !!templateId(template);

export type SmsResult = { sent: true } | { sent: false; reason: "not_configured" | "failed" };

/**
 * Send one templated SMS to an Indian mobile number (10 digits, no country code).
 * Never throws: a failed SMS must not undo whatever the caller just saved.
 */
export const sendSms = async (
  template: SmsTemplate,
  phone: string,
  variables: Record<string, string>
): Promise<SmsResult> => {
  const authKey = process.env.MSG91_AUTH_KEY;
  const id = templateId(template);
  if (!authKey || !id) return { sent: false, reason: "not_configured" };

  try {
    const res = await fetch(MSG91_FLOW_URL, {
      method: "POST",
      headers: { authkey: authKey, accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({
        template_id: id,
        short_url: "0",
        recipients: [{ mobiles: `91${phone}`, ...variables }],
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = (await res.json().catch(() => null)) as { type?: string; message?: string } | null;
    if (!res.ok || body?.type === "error") {
      logger.error("MSG91 SMS failed", { template, status: res.status, message: body?.message });
      return { sent: false, reason: "failed" };
    }
    return { sent: true };
  } catch (error) {
    logger.error("MSG91 SMS failed", { template, error: String(error) });
    return { sent: false, reason: "failed" };
  }
};
