import { createHash, timingSafeEqual } from "crypto";
import { NextRequest } from "next/server";
import { getCompanyManagerSession, type CompanyManagerSession } from "@/lib/auth/companyOwner";
import { AuthError } from "@/lib/auth/session";
import { normalizePhone } from "@/lib/services/customerLinks";
import { MAX_RECIPIENTS, type Parsed } from "@/lib/utils/flats";
import { logger } from "@/lib/utils/logger";

// Connection to WA Hub (the `wp` project), which owns the WhatsApp number and does
// the sending: opt-outs, sending hours, the daily limit and delays are applied there.
//
//   WA_HUB_URL           where WA Hub runs, e.g. http://localhost:3000
//   WA_HUB_API_KEY       same value as PORTAL_API_KEY in WA Hub
//   WHATSAPP_CLIENT_IDS  company (Client) ids allowed to send, comma separated.
//                        There is one number, so this is off for everyone else.

export const whatsappClientIds = (): string[] => (process.env.WHATSAPP_CLIENT_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean);

export const whatsappAllowed = (clientId: string): boolean =>
  !!process.env.WA_HUB_URL && !!process.env.WA_HUB_API_KEY && whatsappClientIds().includes(clientId);

/** True when WA Hub itself is calling, i.e. it sent the shared key. */
export const isHubRequest = (req: Request): boolean => {
  const key = process.env.WA_HUB_API_KEY ?? "";
  if (key.length < 24) return false;
  const hash = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(hash((req.headers.get("authorization") ?? "").replace(/^Bearer /, "")), hash(key));
};

/** The signed-in owner/admin, if their company may send on WhatsApp. Throws AuthError otherwise. */
export const getWhatsAppSession = async (req: NextRequest): Promise<CompanyManagerSession> => {
  const session = await getCompanyManagerSession(req);
  if (!whatsappAllowed(session.clientId)) {
    throw new AuthError("WhatsApp sending isn't switched on for your company", 403);
  }
  return session;
};

export class HubError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "HubError";
    this.status = status;
  }
}

export const hubRequest = async <T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> => {
  let res: Response;
  try {
    res = await fetch(`${process.env.WA_HUB_URL!.replace(/\/+$/, "")}/api/integrations/portal${path}`, {
      method: init.method ?? "GET",
      headers: { Authorization: `Bearer ${process.env.WA_HUB_API_KEY}`, "Content-Type": "application/json" },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    logger.error("WA Hub unreachable", error);
    throw new HubError("Can't reach the WhatsApp server. Try again in a moment.", 502);
  }
  const json = (await res.json().catch(() => null)) as any;
  if (!res.ok || !json) {
    logger.error("WA Hub refused a request", { path, status: res.status, error: json?.error });
    // The hub's own 401 is a setup problem, not the signed-in person's session
    if (res.status === 401 || res.status === 503) throw new HubError("The WhatsApp server isn't set up correctly. Check its API key.", 502);
    throw new HubError(json?.error || "The WhatsApp server had a problem", res.status >= 400 && res.status < 500 ? res.status : 502);
  }
  return json as T;
};

/** The people to send to, once each. */
export const parseRecipients = (input: unknown): Parsed<{ name: string; phone: string }[]> => {
  const byPhone = new Map<string, { name: string; phone: string }>();
  for (const r of Array.isArray(input) ? input : []) {
    const phone = String(r?.phone ?? "").trim().slice(0, 30);
    if (phone && !byPhone.has(normalizePhone(phone))) byPhone.set(normalizePhone(phone), { name: String(r?.name ?? "").trim().slice(0, 100), phone });
  }
  if (!byPhone.size) return { ok: false, error: "Choose who to send to" };
  if (byPhone.size > MAX_RECIPIENTS) return { ok: false, error: `Send to at most ${MAX_RECIPIENTS} people at a time` };
  return { ok: true, data: [...byPhone.values()] };
};

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
