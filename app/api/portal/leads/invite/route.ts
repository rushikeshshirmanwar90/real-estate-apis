import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { authErrorResponse } from "@/lib/auth/session";
import { interestOptions, newLead } from "@/lib/leads/engine";
import { WORDS, openingChoices } from "@/lib/leads/text";
import { LANGS, type InviteText, type Lang } from "@/lib/leads/types";
import { LeadEnquiry } from "@/lib/models/LeadEnquiry";
import { normalizePhone } from "@/lib/services/customerLinks";
import { loadStock, whatsappKey } from "@/lib/services/leadChat";
import { readJson } from "@/lib/services/portalBuildings";
import { HubError, UUID, getWhatsAppSession, hubRequest, parseRecipients } from "@/lib/services/waHub";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { MAX_MESSAGE, formatPrice } from "@/lib/utils/flats";
import { logger } from "@/lib/utils/logger";

const DAYS_BETWEEN_INVITES = 7;
const isLang = (v: unknown): v is Lang => typeof v === "string" && Object.hasOwn(LANGS, v);

// GET /api/portal/leads/invite: the suggested invitation in each language
export const GET = async (req: NextRequest) => {
  let session;
  try {
    session = await getWhatsAppSession(req);
  } catch (error) {
    return authErrorResponse(error);
  }
  try {
    await connect();
    const { company, flats, places } = await loadStock(session.clientId);
    const prices = flats.flatMap((f) => (f.price ? [f.price] : []));
    const place = places.slice(0, 2).map((p) => [p.name, p.address.split(", ").at(-1)].filter(Boolean).join(", ")).join("; ");
    const texts = Object.fromEntries(
      (Object.keys(LANGS) as Lang[]).map((lang) => {
        const w = WORDS[lang];
        const what = flats.length ? w.openingStock(place, prices.length ? formatPrice(Math.min(...prices)) : "") : "";
        return [lang, { message: w.opening(company, what).replace(/ +\n/g, "\n"), choices: openingChoices(lang) }];
      })
    ) as Record<Lang, InviteText>;
    return successResponse(texts);
  } catch (error) {
    logger.error("GET /portal/leads/invite error", error);
    return errorResponse("Failed to prepare the invitation", 500);
  }
};

// POST /api/portal/leads/invite { requestId, lang, message, recipients: [{ name?, phone }] }
// Asks people on WhatsApp whether they want a home. Their answers are handled by the lead chat.
export const POST = async (req: NextRequest) => {
  let session;
  try {
    session = await getWhatsAppSession(req);
  } catch (error) {
    return authErrorResponse(error);
  }
  try {
    const { clientId } = session;
    const body = await readJson(req);
    const { requestId, lang } = body;
    if (typeof requestId !== "string" || !UUID.test(requestId)) return errorResponse("requestId is required", 400);
    if (!isLang(lang)) return errorResponse("Choose a language", 400);
    const message = typeof body.message === "string" ? body.message.trim() : "";
    if (!message) return errorResponse("Write a message", 400);
    const text = `${message}\n\n${openingChoices(lang)}`;
    if (text.length > MAX_MESSAGE) return errorResponse("Shorten the message", 400);
    const parsed = parseRecipients(body.recipients);
    if (!parsed.ok) return errorResponse(parsed.error, 400);

    // Leave out people who said no, are already talking to us, or were asked this week
    await connect();
    const known = (await LeadEnquiry.find({ clientId, phone: { $in: parsed.data.map((r) => normalizePhone(r.phone)) } }).select("phone status lastAt outreachId").lean()) as any[];
    const recent = Date.now() - DAYS_BETWEEN_INVITES * 86_400_000;
    const again = new Set(known.filter((l) => l.outreachId === requestId).map((l) => l.phone));
    const leaveOut = new Set(
      known.filter((l) => l.outreachId !== requestId && !(l.status === "Later" || (l.status === "Contacted" && new Date(l.lastAt).getTime() < recent))).map((l) => l.phone)
    );
    const recipients = parsed.data.filter((r) => !leaveOut.has(normalizePhone(r.phone)) || again.has(normalizePhone(r.phone)));
    if (!recipients.length) return errorResponse("Everyone you chose is already a lead, said no, or was invited in the last 7 days", 409);

    const nameFor = (name: string) => name || (lang === "en" ? "there" : "जी");
    const result = await hubRequest<{ id: string; total: number; skipped?: string[] }>("/campaigns", {
      method: "POST",
      body: {
        requestId, clientId, text,
        name: `Lead invitation, ${recipients.length} ${recipients.length === 1 ? "person" : "people"}`,
        recipients: recipients.map((r) => ({ ...r, vars: { name: nameFor(r.name) } })),
      },
    });

    // Known to the lead chat from here on, so it answers when they reply
    const refused = new Set((result.skipped ?? []).map((p) => normalizePhone(p)));
    const invited = recipients.filter((r) => !refused.has(normalizePhone(r.phone)));
    const now = new Date();
    const blank = newLead("whatsapp");
    const bot = { ...blank.bot, step: "interest", options: interestOptions(lang) };
    const writes = invited.filter((r) => !again.has(normalizePhone(r.phone)));
    if (writes.length) {
      await LeadEnquiry.bulkWrite(
        writes.map((r) => ({
          updateOne: {
            filter: { clientId, key: whatsappKey(r.phone) },
            update: {
              $set: { status: "Contacted", lang, bot, outreachId: requestId, lastAt: now, followUpAt: null, needsTeam: false, last: null },
              $push: { messages: { at: now, from: "bot", text: text.replace("{{name}}", nameFor(r.name)) } },
              $inc: { rev: 1 },
              $setOnInsert: { channel: "whatsapp", name: r.name, phone: normalizePhone(r.phone), heat: "Cold", answers: {}, liked: [], visit: null, notes: "" },
            },
            upsert: true,
          },
        })) as any,
        { ordered: false }
      );
    }
    logger.info("Lead invitation started", { clientId, campaignId: result.id, recipients: invited.length });
    return successResponse({ id: result.id, invited: invited.length, leftOut: parsed.data.length - invited.length }, "Sending started", 201);
  } catch (error) {
    if (error instanceof HubError) return errorResponse(error.message, error.status);
    logger.error("POST /portal/leads/invite error", error);
    return errorResponse("Failed to send the invitation", 500);
  }
};
