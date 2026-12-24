import { createHash, randomInt } from "crypto";
import { Types } from "mongoose";
import connect from "@/lib/db";
import { Building } from "@/lib/models/Building";
import { LeadEnquiry, LeadSettings } from "@/lib/models/LeadEnquiry";
import { Projects } from "@/lib/models/Project";
import * as ClientModels from "@/lib/models/super-admin/Client";
import { heatOf, startChat, takeTurn, type Ctx, type Flat, type LeadState, type Reply, type Stock } from "@/lib/leads/engine";
import { ENDED_BY_STOP, SLOT_LABEL, type ChatMessage } from "@/lib/leads/types";
import { normalizePhone } from "@/lib/services/customerLinks";
import { hasBuyer } from "@/lib/utils/flats";
import { logger } from "@/lib/utils/logger";
import { resolveRecipientsFromDB, sendNotificationsToRecipients } from "@/lib/utils/notificationSender";

// Runs the lead chat (lib/leads/engine.ts) against the database: reads the flats for
// sale, keeps each conversation in LeadEnquiry, and tells the team about good leads.

export const webKey = (session: string): string => `web:${createHash("sha256").update(session).digest("hex")}`;
export const whatsappKey = (phone: string): string => `wa:${normalizePhone(phone)}`;

const MAX_MESSAGES = 300;
/** More than this in an hour isn't a person looking for a flat (often another bot) */
const MAX_PER_HOUR = 40;
const WEB_DRAFT_DAYS = 7;

/** What this company can offer right now. */
export const loadStock = async (clientId: string): Promise<Stock> => {
  const id = new Types.ObjectId(clientId);
  const [client, projects] = (await Promise.all([
    (ClientModels as any).Client.findById(id).select("name").lean(),
    Projects.find({ clientId: id }).select("name address area city latitude longitude images").sort({ _id: -1 }).lean(),
  ])) as [any, any[]];
  const buildings = (await Building.find({ projectId: { $in: projects.map((p) => p._id) } }).select("name projectId images floors").lean()) as any[];

  const byId = new Map(projects.map((p) => [String(p._id), p]));
  const flats: Flat[] = buildings.flatMap((b) => {
    const project = byId.get(String(b.projectId));
    return (b.floors ?? []).flatMap((f: any) =>
      (f.units ?? [])
        .filter((u: any) => u.status === "Available" && !u.sold && !hasBuyer(u))
        .map((u: any): Flat => ({
          id: String(u._id), buildingId: String(b._id), projectId: String(project._id), projectName: project.name, building: b.name,
          number: u.unitNumber, type: u.type, area: u.area, carpetArea: u.carpetArea, price: u.price,
          floorNumber: f.floorNumber, floorName: f.floorName, facing: u.facing, bathrooms: u.bathrooms, balconies: u.balconies, parking: u.parking,
          image: [...(u.images ?? []), ...(b.images ?? []), ...(project.images ?? [])].find((x: unknown) => typeof x === "string" && x.startsWith("https://")),
        }))
    );
  });

  const selling = projects.filter((p) => flats.some((f) => f.projectId === String(p._id)));
  return {
    company: client?.name || "our company",
    flats,
    places: (selling.length ? selling : projects).map((p) => ({
      id: String(p._id),
      name: p.name,
      address: [...new Set([p.address, p.area, p.city].filter(Boolean))].join(", "),
      ...(p.latitude && p.longitude && { mapUrl: `https://maps.google.com/?q=${p.latitude},${p.longitude}` }),
    })),
  };
};

/** This company's lead settings, made on first use. */
export const leadSettings = async (clientId: string): Promise<{ clientId: string; code: string; linkOn: boolean; botOn: boolean }> => {
  for (;;) {
    const found = (await LeadSettings.findOne({ clientId }).lean()) as any;
    if (found) return found;
    // No 0/O or 1/I, as people may copy it by hand
    const code = Array.from({ length: 8 }, () => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[randomInt(32)]).join("");
    await LeadSettings.create({ clientId, code }).catch((e: any) => {
      if (e?.code !== 11000) throw e;
    });
  }
};

/** The company behind an enquiry page, if its owner has turned the page on. */
export const enquiryCompany = async (code: string): Promise<{ clientId: string; name: string; logo: string } | null> => {
  if (!/^[A-Z2-9]{8}$/.test(code)) return null;
  await connect();
  const settings = (await LeadSettings.findOne({ code, linkOn: true }).select("clientId").lean()) as any;
  if (!settings) return null;
  const client = (await (ClientModels as any).Client.findById(settings.clientId).select("name logo").lean()) as any;
  return client && { clientId: settings.clientId, name: client.name, logo: client.logo ?? "" };
};

const STATE_KEYS = ["channel", "name", "phone", "lang", "status", "answers", "liked", "visit", "followUpAt", "needsTeam", "bot"] as const;
const stateOf = (doc: any): LeadState => structuredClone(Object.fromEntries(STATE_KEYS.map((k) => [k, doc[k]]))) as LeadState;

const said = (text: string, at: Date): ChatMessage => ({ at, from: "lead", text });
const replied = (replies: Reply[], at: Date): ChatMessage[] => replies.map((r) => ({ at, from: "bot", ...r }));

export interface Incoming {
  clientId: string;
  key: string;
  text: string;
  /** Lets a repeated delivery be recognised */
  messageId?: string;
  /** Makes the lead when there is none yet. Without it, unknown people are ignored. */
  create?: () => LeadState;
  /** This message starts the chat, e.g. from the WhatsApp link. A lead who is already known starts again. */
  opensChat?: boolean;
  /** Automatic replies are off for the company: keep the message for the team, answer nothing */
  muted?: boolean;
}

/** Handles one message from a lead and saves the conversation. null when there is no such lead. */
export const receiveMessage = async (input: Incoming): Promise<Reply[] | null> => {
  const { clientId, key, messageId } = input;
  const stock = await loadStock(clientId);
  const text = input.text.trim().slice(0, 1000);

  for (let attempt = 0; attempt < 5; attempt++) {
    const doc = (await LeadEnquiry.findOne({ clientId, key }).lean()) as any;
    if (!doc && !input.create) return null;
    if (doc && messageId && doc.last?.id === messageId) return doc.last.replies;

    const now = new Date();
    const ctx: Ctx = { stock, now };
    const state = doc ? stateOf(doc) : input.create!();
    const before = doc ? { status: doc.status, phone: doc.phone, needsTeam: doc.needsTeam } : { status: "", phone: "", needsTeam: false };
    const messages: ChatMessage[] = [...(doc?.messages ?? [])];
    let replies: Reply[];

    if (!doc && !input.opensChat) messages.push(...replied(startChat(ctx, state), now));
    messages.push(said(text || "(photo, voice note or file)", now));
    const lately = messages.filter((m) => m.from === "lead" && now.getTime() - new Date(m.at).getTime() < 3_600_000).length;
    if (state.bot.on && lately > MAX_PER_HOUR) {
      logger.warn("Lead chat paused: too many messages", { clientId, lead: String(doc?._id) });
      state.bot.on = false;
    }
    if (!doc && input.opensChat) replies = startChat(ctx, state, text);
    else if (input.muted) replies = [];
    else replies = takeTurn(ctx, state, input.opensChat ? "menu" : text);
    if (input.muted) {
      replies = [];
      state.needsTeam = true;
    }
    messages.push(...replied(replies, now));

    const set = {
      ...state,
      heat: heatOf(state),
      messages: messages.slice(-MAX_MESSAGES),
      last: messageId ? { id: messageId, replies } : null,
      lastAt: now,
    };
    const draft = state.channel === "web" && !state.phone;
    let id = doc?._id;
    if (doc) {
      const saved = await LeadEnquiry.updateOne(
        { _id: doc._id, rev: doc.rev },
        { $set: set, $inc: { rev: 1 }, ...(!draft && doc.expiresAt && { $unset: { expiresAt: 1 } }) }
      );
      // Another message was saved in between: read again and redo this one
      if (!saved.modifiedCount) continue;
    } else {
      try {
        id = (await LeadEnquiry.create({ clientId, key, ...set, ...(draft && { expiresAt: new Date(now.getTime() + WEB_DRAFT_DAYS * 86_400_000) }) }))._id;
      } catch (e: any) {
        if (e?.code === 11000) continue;
        throw e;
      }
    }
    void tellTeam(clientId, String(id), state, before);
    return replies;
  }
  throw new Error("Lead is changing too fast");
};

/** STOP on WhatsApp, or a team member answering from the phone: the chat goes quiet. */
export const quietLead = async (key: string, clientIds: string[], why: "stop" | "takeover"): Promise<void> => {
  const filter = { key, clientId: { $in: clientIds } };
  await LeadEnquiry.updateMany(filter, { $set: { "bot.on": false, ...(why === "takeover" && { needsTeam: false }) }, $inc: { rev: 1 } });
  if (why === "stop") {
    await LeadEnquiry.updateMany({ ...filter, status: { $in: ENDED_BY_STOP } }, { $set: { status: "Not interested", heat: "Cold", needsTeam: false }, $inc: { rev: 1 } });
  }
};

/** A push notification in the Xsite app for a new number, a visit or a call request. Never blocks the chat. */
const tellTeam = async (clientId: string, leadId: string, s: LeadState, before: { status: string; phone: string; needsTeam: boolean }): Promise<void> => {
  const who = [s.name, s.phone].filter(Boolean).join(", ");
  const wants = [s.answers.type, s.answers.projectName].filter(Boolean).join(", ");
  const note =
    s.status === "Visit booked" && before.status !== "Visit booked" && s.visit
      ? { title: "Site visit requested", body: `${who}: ${s.visit.flat}, ${s.visit.date}, ${SLOT_LABEL[s.visit.slot]}` }
      : s.status === "Call requested" && before.status !== "Call requested"
        ? { title: "A lead wants a call", body: [who, wants].filter(Boolean).join(": ") }
        : s.status === "Interested" && s.phone && (!before.phone || before.status === "Contacted")
          ? { title: "New lead", body: [who, wants].filter(Boolean).join(": ") }
          : null;
  if (!note) return;
  try {
    const recipients = (await resolveRecipientsFromDB(clientId)).filter((r) => r.userType === "admin");
    if (recipients.length) await sendNotificationsToRecipients({ ...note, category: "lead", action: "lead", data: { leadId }, recipients });
  } catch (error) {
    logger.error("Couldn't notify the team about a lead", error);
  }
};
