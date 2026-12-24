import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { newLead } from "@/lib/leads/engine";
import { numbered } from "@/lib/leads/text";
import { nameIn } from "@/lib/leads/understand";
import { LeadEnquiry, LeadSettings } from "@/lib/models/LeadEnquiry";
import { normalizePhone } from "@/lib/services/customerLinks";
import { quietLead, receiveMessage, whatsappKey } from "@/lib/services/leadChat";
import { readJson } from "@/lib/services/portalBuildings";
import { isHubRequest, whatsappClientIds } from "@/lib/services/waHub";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

// POST /api/whatsapp/incoming — called by WA Hub (the `wp` project) for each direct message.
//   { event: "message" | "stop" | "takeover", phone, name?, text?, messageId? }
// → { replies: [{ text, imageUrl? }] } for WA Hub to send.
//
// Only people who were invited from the portal, or who wrote the company's code from its
// WhatsApp link, get answers. Anyone else is ignored and nothing about them is stored.

export const POST = async (req: NextRequest) => {
  if (!isHubRequest(req)) return errorResponse("Wrong API key", 401);
  try {
    const clientIds = whatsappClientIds();
    const body = await readJson(req);
    const phone = normalizePhone(body.phone);
    const none = () => successResponse({ replies: [] });
    if (phone.length < 8 || !clientIds.length) return none();
    await connect();
    const key = whatsappKey(phone);

    if (body.event === "stop" || body.event === "takeover") {
      await quietLead(key, clientIds, body.event);
      return none();
    }
    if (body.event !== "message" || typeof body.messageId !== "string" || !body.messageId) return errorResponse("event and messageId are required", 400);

    let text = typeof body.text === "string" ? body.text : "";
    const codes = text.match(/\b[A-HJ-NP-Z2-9]{8}\b/g) ?? [];
    let settings = codes.length ? ((await LeadSettings.findOne({ code: { $in: codes }, clientId: { $in: clientIds } }).lean()) as any) : null;
    const opensChat = !!settings;
    if (settings) text = text.replace(new RegExp(`\\(?\\b(?:ref|code)?[:\\s]*${settings.code}\\b\\)?`, "i"), "").trim();
    else {
      const lead = (await LeadEnquiry.findOne({ key, clientId: { $in: clientIds } }).sort({ lastAt: -1 }).select("clientId").lean()) as any;
      if (!lead) return none();
      settings = await LeadSettings.findOne({ clientId: lead.clientId }).lean();
      settings ??= { clientId: lead.clientId, botOn: true };
    }

    const replies = await receiveMessage({
      clientId: settings.clientId, key, text, messageId: body.messageId, opensChat, muted: !settings.botOn,
      ...(opensChat && { create: () => newLead("whatsapp", { phone, name: nameIn(String(body.name ?? "")) ?? "" }) }),
    });
    return successResponse({
      replies: (replies ?? []).map((r) => ({ text: r.options ? `${r.text}\n\n${numbered(r.options)}` : r.text, imageUrl: r.imageUrl })),
    });
  } catch (error) {
    logger.error("POST /whatsapp/incoming error", error);
    return errorResponse("Something went wrong", 500);
  }
};
