// Adding staff to a company: the owner or an admin finds a registered staff
// member by phone or name and sends a request; accepting it adds them to the team.
// A contractor is added at once, with the contract (addContractorToTeam).
import { Types } from "mongoose";
import { Client } from "@/lib/models/super-admin/Client";
import { Staff } from "@/lib/models/users/Staff";
import { StaffRequest, type IStaffRequest } from "@/lib/models/Xsite/StaffRequest";
import { normalizePhone } from "@/lib/services/customerLinks";
import { PushNotificationService } from "@/lib/services/pushNotificationService";
import { invalidateCachePattern } from "@/lib/utils/redis-helpers";

export const MIN_NAME_LETTERS = 2;
const MAX_RESULTS = 20;
/** How long the company still sees a declined request */
const DECLINED_SHOWN_MS = 7 * 24 * 60 * 60 * 1000;

interface StaffRow {
  _id: unknown;
  firstName?: string;
  lastName?: string;
  phoneNumber?: string;
  role?: string;
  clients?: { clientId: string }[];
}

export type StaffSearchState = "none" | "pending" | "member";

const fullName = (s: { firstName?: string; lastName?: string }) => `${s.firstName ?? ""} ${s.lastName ?? ""}`.trim();

// Search covers every registered staff member, whoever they work for, so it
// never gives out a full phone number or an email.
const maskPhone = (phone: unknown) => {
  const digits = normalizePhone(phone);
  return digits.length >= 4 ? `••••••${digits.slice(-4)}` : "";
};

const publicStaff = (s: StaffRow) => ({
  _id: String(s._id),
  name: fullName(s) || "Staff",
  role: s.role ?? "",
  phone: maskPhone(s.phoneNumber),
});

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The database filter for what was typed, or a message saying what to type instead. */
export const staffSearchFilter = (raw: string): { filter: Record<string, unknown> } | { error: string } => {
  const q = raw.trim().replace(/\s+/g, " ").slice(0, 80);
  if (/^[+\d][\d\s()-]*$/.test(q)) {
    const phone = normalizePhone(q);
    if (phone.length !== 10) return { error: "Enter the full 10-digit contact number." };
    // Stored as typed at sign-up, so allow a country code and spaces or dashes
    return { filter: { phoneNumber: { $regex: `^\\s*(\\+?91|0)?[\\s-]*${phone.split("").join("[\\s-]*")}\\s*$` } } };
  }
  if (q.replace(/\s/g, "").length < MIN_NAME_LETTERS) {
    return { error: `Type at least ${MIN_NAME_LETTERS} letters of the name.` };
  }
  // Every word must start the first or the last name, in any order
  return {
    filter: {
      $and: q.split(" ").map((word) => {
        const starts = { $regex: `(^|\\s)${escapeRegex(word)}`, $options: "i" };
        return { $or: [{ firstName: starts }, { lastName: starts }] };
      }),
    },
  };
};

export async function searchStaff(filter: Record<string, unknown>, clientId: string) {
  const rows = (await Staff.find(filter)
    .select("firstName lastName phoneNumber role clients.clientId")
    .sort({ firstName: 1, lastName: 1 })
    .limit(MAX_RESULTS)
    .lean()) as unknown as StaffRow[];
  const pending = await StaffRequest.find({ clientId, staffId: { $in: rows.map((r) => r._id) }, status: "pending" })
    .select("staffId")
    .lean();
  const asked = new Set(pending.map((p) => String(p.staffId)));
  return rows.map((s) => {
    const member = (s.clients ?? []).some((c) => String(c.clientId) === clientId);
    const state: StaffSearchState = member ? "member" : asked.has(String(s._id)) ? "pending" : "none";
    return { ...publicStaff(s), state };
  });
}

/** What the company sees: requests waiting for an answer, and recently declined ones. */
export async function companyRequests(clientId: string) {
  const requests = await StaffRequest.find({
    clientId,
    $or: [{ status: "pending" }, { status: "declined", respondedAt: { $gte: new Date(Date.now() - DECLINED_SHOWN_MS) } }],
  })
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();
  const staff = (await Staff.find({ _id: { $in: requests.map((r) => r.staffId) } })
    .select("firstName lastName phoneNumber role")
    .lean()) as unknown as StaffRow[];
  const byId = new Map(staff.map((s) => [String(s._id), s]));

  const seen = new Set<string>();
  return requests.flatMap((r) => {
    const person = byId.get(String(r.staffId));
    // Newest per person: asking again hides the earlier "declined"
    if (!person || seen.has(String(r.staffId))) return [];
    seen.add(String(r.staffId));
    return [{ _id: String(r._id), status: r.status, createdAt: r.createdAt, staff: publicStaff(person) }];
  });
}

/** What the staff member sees: companies waiting for their answer. */
export async function staffRequests(staffId: string) {
  const requests = await StaffRequest.find({ staffId, status: "pending" }).sort({ createdAt: -1 }).limit(50).lean();
  const companies = (await Client.find({ _id: { $in: requests.map((r) => r.clientId) } })
    .select("name city")
    .lean()) as unknown as { _id: unknown; name: string; city?: string }[];
  const byId = new Map(companies.map((c) => [String(c._id), c]));
  return requests.flatMap((r) => {
    const company = byId.get(String(r.clientId));
    return company
      ? [{ _id: String(r._id), createdAt: r.createdAt, company: { name: company.name, city: company.city ?? "" } }]
      : [];
  });
}

/** Adds the staff member to the company on both records. Safe to run twice. */
async function linkStaffToCompany(staffId: unknown, clientId: unknown, clientName: string) {
  const company = String(clientId);
  await Staff.updateOne(
    { _id: staffId, "clients.clientId": { $ne: company } },
    { $push: { clients: { clientId: company, clientName, assignedAt: new Date() } } }
  );
  await Client.updateOne({ _id: clientId }, { $addToSet: { staffs: String(staffId) } });
  await Promise.all([invalidateCachePattern(`clients:${company}:staff`), invalidateCachePattern("staff:*")]);
}

/**
 * Accepts a pending request. Returns the company name, or null when the request
 * is no longer open. It is claimed first, so a cancel at the same moment can't
 * also succeed, and reopened if adding the staff member fails.
 */
export async function acceptRequest(requestId: string, staffId: string): Promise<{ clientId: string; clientName: string } | null> {
  const request = await StaffRequest.findOneAndUpdate(
    { _id: requestId, staffId, status: "pending" },
    { $set: { status: "accepted", respondedAt: new Date() } },
    { new: true }
  ).lean<IStaffRequest>();
  if (!request) return null;
  try {
    const client = (await Client.findById(request.clientId).select("name").lean()) as unknown as { name: string } | null;
    if (!client) throw new Error("Company not found");
    await linkStaffToCompany(request.staffId, request.clientId, client.name);
    return { clientId: String(request.clientId), clientName: client.name };
  } catch (error) {
    await StaffRequest.updateOne({ _id: request._id, status: "accepted" }, { $set: { status: "pending" }, $unset: { respondedAt: 1 } });
    throw error;
  }
}

/**
 * A contractor joins the team when a contract is given to them: there is nothing to accept,
 * and a request still waiting for their answer is closed.
 */
export async function addContractorToTeam(staffId: string, clientId: string, clientName: string) {
  await linkStaffToCompany(staffId, clientId, clientName);
  await StaffRequest.updateMany({ staffId, clientId, status: "pending" }, { $set: { status: "accepted", respondedAt: new Date() } });
}

// Messages never throw: a push that can't be sent must not undo a saved request.
const PUSH_OPTIONS = { sound: "default", priority: "high" as const, ttl: 86400 };

export async function notifyStaffAsked(staffId: string, companyName: string) {
  try {
    await PushNotificationService.sendToUsers(
      [staffId],
      "New team request",
      `${companyName} wants to add you to their team. Open Xsite to accept or decline.`,
      { category: "staff_request", action: "received" },
      PUSH_OPTIONS
    );
  } catch (error) {
    console.error("Staff request notification failed (ignored):", error);
  }
}

export async function notifyCompanyAnswered(clientId: string, staffId: string, accepted: boolean) {
  try {
    const staff = (await Staff.findById(staffId).select("firstName lastName").lean()) as unknown as StaffRow | null;
    const name = (staff && fullName(staff)) || "A staff member";
    await PushNotificationService.sendToClientAdmins(
      clientId,
      accepted ? "Staff joined your team" : "Team request declined",
      accepted ? `${name} accepted your request and is now on your team.` : `${name} declined your request to join your team.`,
      { category: "staff_request", action: accepted ? "accepted" : "declined" },
      PUSH_OPTIONS
    );
  } catch (error) {
    console.error("Staff request notification failed (ignored):", error);
  }
}

export const isId = (id: unknown): id is string => typeof id === "string" && /^[0-9a-f]{24}$/i.test(id) && Types.ObjectId.isValid(id);
