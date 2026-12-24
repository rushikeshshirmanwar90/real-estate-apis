// Calls and display helpers for the owner portal's Leads tab.
import { SLOT_LABEL, type Heat, type InviteText, type Lang, type LeadAnswers, type LeadDetail, type LeadSettingsView, type LeadStatus, type LeadSummary, type MatchingFlat, type Visit } from "@/lib/leads/types";
import { apiRequest } from "@/lib/portal/api";
import { formatPrice } from "@/lib/utils/flats";

const call = async <T>(path: string, method = "GET", body?: unknown): Promise<T> => (await apiRequest<{ data: T }>(`/api/portal/leads${path}`, { method, body })).data;

export interface LeadList {
  leads: LeadSummary[];
  /** Web visitors who stopped before leaving a number */
  unfinished: number;
  settings: LeadSettingsView;
}
export interface LeadPage {
  lead: LeadDetail;
  matches: MatchingFlat[];
  exact: boolean;
}
export type LeadChanges = Partial<{ status: LeadStatus; notes: string; name: string; botOn: boolean; handled: true; followUpAt: string | null }>;

export const fetchLeads = () => call<LeadList>("");
export const fetchLead = (id: string) => call<LeadPage>(`/${id}`);
export const updateLead = async (id: string, changes: LeadChanges) => (await call<{ lead: LeadDetail }>(`/${id}`, "PATCH", changes)).lead;
export const deleteLead = (id: string) => call<null>(`/${id}`, "DELETE");
export const updateLeadSettings = (changes: Partial<LeadSettingsView>) => call<LeadSettingsView>("/settings", "PATCH", changes);
export const fetchInviteTexts = () => call<Record<Lang, InviteText>>("/invite");
export const inviteLeads = (input: { requestId: string; lang: Lang; message: string; recipients: { name: string; phone: string }[] }) =>
  call<{ id: string; invited: number; leftOut: number }>("/invite", "POST", input);

const today = () => new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 10);
const CLOSED: LeadStatus[] = ["Not interested", "Bought"];

export const isFollowUpDue = (l: LeadSummary) => !!l.followUpAt && !CLOSED.includes(l.status) && new Date(l.followUpAt).getTime() <= Date.now();
/** Someone on the team should do something: answer, call, or follow up. */
export const needsYou = (l: LeadSummary) => l.needsTeam || isFollowUpDue(l);
export const isUpcoming = (v: Visit | null): v is Visit => !!v && v.date >= today();

export const budgetText = ({ budgetAsked, budgetMin: min, budgetMax: max }: LeadAnswers): string =>
  !budgetAsked ? "" : min && max ? `${formatPrice(min)} to ${formatPrice(max)}` : max ? `Up to ${formatPrice(max)}` : min ? `Above ${formatPrice(min)}` : "Not decided";
export const wantsText = (a: LeadAnswers): string => [a.type === "Any" ? "Any type" : a.type, a.projectName].filter(Boolean).join(", ");

const day = (d: string, options: Intl.DateTimeFormatOptions = {}) => new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", timeZone: "Asia/Kolkata", ...options }).format(new Date(d));
export const dateText = (d: string) => day(d, { year: "numeric" });
export const timeText = (d: string) => day(d, { hour: "numeric", minute: "2-digit" });
export const visitText = (v: Visit) => `${day(`${v.date}T00:00:00+05:30`, { weekday: "short" })}, ${SLOT_LABEL[v.slot]}`;

export const phoneText = (phone: string) => (phone.length === 10 ? `${phone.slice(0, 5)} ${phone.slice(5)}` : `+${phone}`);
/** With the country code, for tel: and wa.me links. */
export const fullPhone = (phone: string) => (phone.length === 10 ? `91${phone}` : phone);

const HEAT_ORDER: Record<Heat, number> = { Hot: 0, Warm: 1, Cold: 2 };
export const byImportance = (a: LeadSummary, b: LeadSummary) => Number(needsYou(b)) - Number(needsYou(a)) || HEAT_ORDER[a.heat] - HEAT_ORDER[b.heat] || b.lastAt.localeCompare(a.lastAt);

export const leadsCsv = (leads: LeadSummary[]): string => {
  const rows = leads.map((l) => [
    l.name, fullPhone(l.phone), l.status, l.heat, l.answers.projectName ?? "", l.answers.type ?? "", budgetText(l.answers), l.visit ? `${l.visit.date}, ${SLOT_LABEL[l.visit.slot]}` : "", l.visit?.flat ?? "",
    l.followUpAt ? dateText(l.followUpAt) : "", l.channel === "web" ? "Enquiry page" : "WhatsApp", dateText(l.createdAt), timeText(l.lastAt),
  ]);
  const head = ["Name", "Phone", "Stage", "Interest", "Project", "Type", "Budget", "Visit", "Flat", "Follow up", "Came from", "Added", "Last message"];
  // A leading = + - @ would run as a formula in Excel, and names are typed by strangers
  const cell = (v: string) => `"${(/^[=+\-@\t\r]/.test(v) ? `'${v}` : v).replace(/"/g, '""')}"`;
  return "\uFEFF" + [head, ...rows].map((r) => r.map(cell).join(",")).join("\r\n");
};
