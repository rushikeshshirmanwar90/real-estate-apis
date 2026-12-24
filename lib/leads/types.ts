// Shapes and lists shared by the lead chat (server) and the portal's Leads screens.
// No database or browser code here.
import type { UnitType } from "@/lib/utils/flats";

export const LEAD_STATUSES = ["Contacted", "Interested", "Call requested", "Visit booked", "Later", "Not interested", "Bought"] as const;
export type LeadStatus = (typeof LEAD_STATUSES)[number];

export const HEATS = ["Hot", "Warm", "Cold"] as const;
export type Heat = (typeof HEATS)[number];

export const LANGS = { en: "English", hi: "हिन्दी", mr: "मराठी" } as const;
export type Lang = keyof typeof LANGS;

export type Channel = "whatsapp" | "web";
export type Timeline = "1m" | "3m" | "6m" | "exploring";
export type Slot = "morning" | "afternoon" | "evening";

/** STOP turns these into "Not interested". A booked visit or a call request still needs the team. */
export const ENDED_BY_STOP: LeadStatus[] = ["Contacted", "Interested", "Later"];

/** Labels for the portal, always in English. The chat's own words are in text.ts. */
export const TIMELINE_LABEL: Record<Timeline, string> = { "1m": "Within a month", "3m": "1 to 3 months", "6m": "3 to 6 months", exploring: "Just exploring" };
export const SLOT_LABEL: Record<Slot, string> = { morning: "10 am to 12 pm", afternoon: "12 to 4 pm", evening: "4 to 6 pm" };

export interface LeadAnswers {
  /** "any" when they have no preference */
  projectId?: string;
  projectName?: string;
  /** "Any" when they aren't sure */
  type?: UnitType | "Any";
  /** Set once the budget question is answered, even with "not decided" */
  budgetAsked?: boolean;
  budgetMin?: number | null;
  budgetMax?: number | null;
  timeline?: Timeline;
  loan?: boolean;
}

export interface PickedFlat {
  unitId: string;
  buildingId: string;
  projectId: string;
  label: string;
}

export interface Visit {
  /** YYYY-MM-DD, India time */
  date: string;
  slot: Slot;
  flat: string;
}

export interface ChatMessage {
  at: string | Date;
  from: "lead" | "bot";
  text: string;
  options?: string[];
  imageUrl?: string;
}

export interface LeadSummary {
  _id: string;
  channel: Channel;
  name: string;
  phone: string;
  lang: Lang;
  status: LeadStatus;
  heat: Heat;
  answers: LeadAnswers;
  liked: PickedFlat[];
  visit: Visit | null;
  followUpAt: string | null;
  /** They wrote something the assistant couldn't answer, or asked for a person */
  needsTeam: boolean;
  lastAt: string;
  createdAt: string;
}

export interface LeadDetail extends LeadSummary {
  notes: string;
  botOn: boolean;
  messages: ChatMessage[];
}

/** A flat for sale that fits a lead, for the portal. */
export interface MatchingFlat {
  id: string;
  buildingId: string;
  projectId: string;
  projectName: string;
  building: string;
  number: string;
  type: UnitType;
  area: number;
  price?: number | null;
}

export interface LeadSettingsView {
  code: string;
  linkOn: boolean;
  botOn: boolean;
}

export interface InviteText {
  /** Editable by the owner; {{name}} becomes each person's name */
  message: string;
  /** Always added: the choices and how to stop */
  choices: string;
}
