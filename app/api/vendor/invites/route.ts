import { render } from "@react-email/components";
import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { clientAccessError } from "@/lib/auth/session";
import { requireLinkCaller } from "@/lib/auth/vendor";
import { Client } from "@/lib/models/super-admin/Client";
import { Vendor } from "@/lib/models/Xsite/Vendor";
import { VendorInvite } from "@/lib/models/Xsite/VendorInvite";
import { sendSms } from "@/lib/services/sms";
import { appDownloadUrl, favouriteLink, normalizeIndianMobile } from "@/lib/services/vendorLinks";
import { fieldErrorResponse } from "@/lib/services/vendorInput";
import { transporter } from "@/lib/transporter";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";
import { isValidEmail } from "@/lib/utils/validation";
import { SupplierInviteEmail } from "@/components/mail/VendorEmails";

/**
 * POST /api/vendor/invites (Xsite-Vendor-Plan.md step 14)
 * Body: { clientId, name, phone?, email? }. Company owner only.
 *
 * A builder invites a supplier they already buy from:
 * - already a live shop on Xsite (same phone or email) → saved as a favourite
 *   straight away, nothing is sent ("linked");
 * - registered but not live yet → the invite is saved, nothing is sent, and it
 *   becomes a favourite when the shop goes live ("registered");
 * - otherwise → an SMS (MSG91) and/or email invite goes out ("sent"), and the
 *   shop becomes a favourite once it registers and goes live.
 *
 * Inviting the same contact again resends, at most once a day and 3 times in
 * all. A company can send at most 20 invites a day (SMS cost).
 * `shareMessage` is returned so the app can also share it by WhatsApp.
 */

const RESEND_AFTER_MS = 24 * 60 * 60 * 1000;
const MAX_SENDS = 3;
const DAILY_LIMIT = 20;

type ExistingInvite = { _id: unknown; status: string; sendCount?: number; lastSentAt?: Date };

const shareMessage = (builderName: string) =>
  `${builderName} invited you to take their material orders on Xsite. Register your shop free: ${appDownloadUrl()}`;

const sendInviteEmail = async (to: string, builderName: string, supplierName: string) => {
  try {
    const html = await render(SupplierInviteEmail({ builderName, supplierName, appUrl: appDownloadUrl() }));
    await transporter.sendMail({
      from: `"Xsite" <${process.env.SMTP_USER}>`,
      to,
      subject: `${builderName} invited you to Xsite`,
      html,
    });
    return true;
  } catch (error) {
    logger.error("Failed to send supplier invite email", { error: String(error) });
    return false;
  }
};

export async function POST(req: NextRequest) {
  const caller = await requireLinkCaller(req);
  if (caller instanceof Response) return caller;
  if (caller.side !== "builder") return errorResponse("Only builders can invite suppliers", 403);

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return errorResponse("Invalid request body", 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return errorResponse("Invalid request body", 400);

  const denied = clientAccessError(caller.session, body.clientId);
  if (denied) return denied;
  if (!caller.canManage) return errorResponse("Only the company owner can invite suppliers", 403);
  const clientId = String(body.clientId);

  // Check the details
  const name = typeof body.name === "string" ? body.name.trim().replace(/\s+/g, " ") : "";
  if (name.length < 2 || name.length > 120) return fieldErrorResponse("name", "Enter the supplier's or shop's name");

  const rawPhone = typeof body.phone === "string" ? body.phone.trim() : "";
  const rawEmail = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!rawPhone && !rawEmail) return fieldErrorResponse("phone", "Enter a mobile number or an email");
  const phone = rawPhone ? normalizeIndianMobile(rawPhone) : null;
  if (rawPhone && !phone) return fieldErrorResponse("phone", "Enter a 10-digit Indian mobile number");
  if (rawEmail && (!isValidEmail(rawEmail) || rawEmail.length > 254)) return fieldErrorResponse("email", "Enter a valid email");
  const email = rawEmail || null;

  const contact = [...(phone ? [{ phone }] : []), ...(email ? [{ email }] : [])];

  try {
    await connect();

    // Already on Xsite?
    const shop = (await Vendor.findOne({ $or: contact }).select("_id shopName status").lean()) as {
      _id: unknown;
      shopName: string;
      status: string;
    } | null;
    if (shop?.status === "active") {
      await favouriteLink(shop._id, clientId, "invite");
      logger.info("Invited supplier is already live; saved as favourite", { clientId, vendorId: String(shop._id) });
      return successResponse(
        { result: "linked", shopName: shop.shopName },
        `${shop.shopName} is already on Xsite. Added to your favourites.`
      );
    }

    const existing = (await VendorInvite.findOne({ clientId, $or: contact })
      .select("_id status sendCount lastSentAt")
      .lean()) as ExistingInvite | null;

    if (shop) {
      // Registered, not live yet: keep the invite so it links when they go live
      if (existing) {
        await VendorInvite.updateOne({ _id: existing._id }, { $set: { name, status: "sent" } });
      } else {
        await VendorInvite.create({
          clientId,
          invitedBy: caller.session.loginUserId,
          name,
          ...(phone ? { phone } : {}),
          ...(email ? { email } : {}),
          sentBy: { sms: false, email: false },
          sendCount: 0,
        });
      }
      return successResponse(
        { result: "registered", shopName: shop.shopName },
        `${shop.shopName} has registered on Xsite. They'll be added to your favourites once their shop is live.`
      );
    }

    // Resend limits
    if (existing) {
      const sendCount = existing.sendCount ?? 0;
      if (sendCount >= MAX_SENDS) {
        return errorResponse(`You've already invited ${name} ${MAX_SENDS} times`, 429);
      }
      if (sendCount > 0 && existing.lastSentAt && Date.now() - new Date(existing.lastSentAt).getTime() < RESEND_AFTER_MS) {
        return errorResponse("Already invited today. You can send it again tomorrow.", 429);
      }
    }
    const sentToday = await VendorInvite.countDocuments({ clientId, lastSentAt: { $gte: new Date(Date.now() - RESEND_AFTER_MS) }, sendCount: { $gt: 0 } });
    if (sentToday >= DAILY_LIMIT) {
      return errorResponse(`You can send up to ${DAILY_LIMIT} invites a day. Please try again tomorrow.`, 429);
    }

    const client = (await Client.findById(clientId).select("name").lean()) as { name?: string } | null;
    const builderName = client?.name?.trim() || "A builder";

    const [sms, mail] = await Promise.all([
      phone ? sendSms("supplierInvite", phone, { builder: builderName, link: appDownloadUrl() }) : Promise.resolve(null),
      email ? sendInviteEmail(email, builderName, name) : Promise.resolve(false),
    ]);
    const sentBy = { sms: !!sms?.sent, email: mail };
    const sent = sentBy.sms || sentBy.email;
    const now = new Date();

    let inviteId: unknown;
    if (existing) {
      await VendorInvite.updateOne(
        { _id: existing._id },
        {
          $set: { name, status: "sent", ...(phone ? { phone } : {}), ...(email ? { email } : {}), ...(sent ? { sentBy, lastSentAt: now } : {}) },
          ...(sent ? { $inc: { sendCount: 1 } } : {}),
        }
      );
      inviteId = existing._id;
    } else {
      const created = await VendorInvite.create({
        clientId,
        invitedBy: caller.session.loginUserId,
        name,
        ...(phone ? { phone } : {}),
        ...(email ? { email } : {}),
        sentBy,
        sendCount: sent ? 1 : 0,
        lastSentAt: now,
      });
      inviteId = created._id;
    }

    logger.info("Supplier invite", { clientId, sms: sentBy.sms, email: sentBy.email, smsSkipped: sms && !sms.sent ? sms.reason : undefined });
    const how = sentBy.sms && sentBy.email ? "by SMS and email" : sentBy.sms ? "by SMS" : sentBy.email ? "by email" : "";
    return successResponse(
      {
        result: sent ? "sent" : "saved",
        inviteId: String(inviteId),
        sentBy,
        shareMessage: shareMessage(builderName),
      },
      sent ? `Invite sent to ${name} ${how}` : `Saved. Share the invite with ${name} yourself.`
    );
  } catch (error) {
    if ((error as { code?: number } | null)?.code === 11000) {
      return errorResponse("This contact is already in your invites", 409);
    }
    logger.error("Failed to invite supplier", { clientId, error: String(error) });
    return errorResponse("Couldn't send the invite. Please try again.", 500, error);
  }
}
