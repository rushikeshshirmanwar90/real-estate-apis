import { randomBytes } from "crypto";
import { NextRequest } from "next/server";
import { newLead, startChat, type Reply } from "@/lib/leads/engine";
import { LANGS, type ChatMessage, type Lang } from "@/lib/leads/types";
import { LeadEnquiry } from "@/lib/models/LeadEnquiry";
import { enquiryCompany, loadStock, receiveMessage, webKey } from "@/lib/services/leadChat";
import { readJson } from "@/lib/services/portalBuildings";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";
import { clientIp, hitRateLimit } from "@/lib/utils/rateLimit";

// The public enquiry page (/enquiry/[code]). No sign-in, so it is limited by IP and
// only works while the company has turned its link on.
//
// GET  the greeting, or the conversation so far when x-enquiry-session is sent
// POST { session, messageId, text, lang } → { replies }

type Params = { params: Promise<{ code: string }> };

const SESSION = /^[\w-]{32}$/;
const langOf = (v: unknown): Lang => (typeof v === "string" && Object.hasOwn(LANGS, v) ? (v as Lang) : "en");

const companyFor = async ({ params }: Params) => (await enquiryCompany((await params).code))?.clientId;
const closed = () => errorResponse("This enquiry page isn't available.", 404);
const tooMany = () => errorResponse("Too many messages. Please try again in a few minutes.", 429);

export const GET = async (req: NextRequest, ctx: Params) => {
  try {
    if (!(await hitRateLimit(`enquiry:get:${clientIp(req)}`, 60, 60)).allowed) return tooMany();
    const clientId = await companyFor(ctx);
    if (!clientId) return closed();

    const session = req.headers.get("x-enquiry-session") ?? "";
    if (SESSION.test(session)) {
      const lead = (await LeadEnquiry.findOne({ clientId, key: webKey(session) }).select("messages lang").lean()) as any;
      if (lead) return successResponse({ session, lang: lead.lang, started: true, messages: lead.messages as ChatMessage[] });
    }

    // Nothing is stored until they write something
    const lang = langOf(req.nextUrl.searchParams.get("lang"));
    const now = new Date();
    const greeting: Reply[] = startChat({ stock: await loadStock(clientId), now }, newLead("web", { lang }));
    return successResponse({ session: randomBytes(24).toString("base64url"), lang, started: false, messages: greeting.map((r) => ({ at: now, from: "bot", ...r })) });
  } catch (error) {
    logger.error("GET /public/enquiry error", error);
    return errorResponse("Something went wrong. Please try again.", 500);
  }
};

export const POST = async (req: NextRequest, ctx: Params) => {
  try {
    const ip = clientIp(req);
    if (!(await hitRateLimit(`enquiry:post:${ip}`, 30, 60)).allowed) return tooMany();
    const clientId = await companyFor(ctx);
    if (!clientId) return closed();

    const body = await readJson(req);
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (typeof body.session !== "string" || !SESSION.test(body.session)) return errorResponse("Reload the page and try again.", 400);
    if (typeof body.messageId !== "string" || !body.messageId || body.messageId.length > 64) return errorResponse("messageId is required", 400);
    if (!text) return errorResponse("Type a message first.", 400);
    if (text.length > 500) return errorResponse("Please keep your message under 500 characters.", 400);

    const key = webKey(body.session);
    if (!(await LeadEnquiry.exists({ clientId, key })) && !(await hitRateLimit(`enquiry:new:${ip}`, 20, 3600)).allowed) return tooMany();

    const replies = await receiveMessage({ clientId, key, text, messageId: body.messageId, create: () => newLead("web", { lang: langOf(body.lang) }) });
    return successResponse({ replies });
  } catch (error) {
    logger.error("POST /public/enquiry error", error);
    return errorResponse("Something went wrong. Please try again.", 500);
  }
};
