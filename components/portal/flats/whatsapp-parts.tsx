"use client";

import { useEffect, useMemo, useState } from "react";
import { FormDialog } from "@/components/portal/flats/parts";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { errorMessage } from "@/lib/portal/api";
import { fetchKnownPeople, fetchSendProgress, type KnownPerson, type SendProgress, type WhatsAppStatus } from "@/lib/portal/flats";
import { MAX_RECIPIENTS } from "@/lib/utils/flats";

// Choosing who gets a WhatsApp message, and following how the sending goes.
// Used for sending flats and for inviting leads.

const digits = (phone: string) => phone.replace(/\D/g, "").slice(-10);

/** One person per line: "9876543210" or "Asha Patil, 9876543210". */
const parseTyped = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const cut = line.lastIndexOf(",");
      return cut < 0 ? { name: "", phone: line } : { name: line.slice(0, cut).trim(), phone: line.slice(cut + 1).trim() };
    });

export function useRecipients() {
  const [people, setPeople] = useState<KnownPerson[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [typed, setTyped] = useState("");

  useEffect(() => {
    fetchKnownPeople()
      .then(setPeople)
      .catch((e) => {
        setPeople([]);
        setLoadError(errorMessage(e));
      });
  }, []);

  const recipients = useMemo(() => {
    const byPhone = new Map<string, { name: string; phone: string }>();
    for (const p of [...(people ?? []).filter((x) => chosen.has(x.phone)), ...parseTyped(typed)]) {
      const key = digits(p.phone);
      if (!byPhone.has(key)) byPhone.set(key, { name: p.name, phone: p.phone });
    }
    return [...byPhone.values()];
  }, [people, chosen, typed]);

  const bad = recipients.find((r) => digits(r.phone).length < 8);
  const problem = bad
    ? `"${bad.phone}" isn't a phone number. Put one person on each line.`
    : recipients.length > MAX_RECIPIENTS
      ? `Send to at most ${MAX_RECIPIENTS} people at a time.`
      : null;

  return { people, loadError, chosen, setChosen, typed, setTyped, recipients, problem };
}

export function RecipientPicker({ state, status }: { state: ReturnType<typeof useRecipients>; status: WhatsAppStatus }) {
  const { people, loadError, chosen, setChosen, typed, setTyped } = state;
  const [query, setQuery] = useState("");
  const shown = (people ?? []).filter((p) => `${p.name} ${p.phone} ${p.detail}`.toLowerCase().includes(query.trim().toLowerCase()));
  const allShown = shown.length > 0 && shown.every((p) => chosen.has(p.phone));

  const toggle = (phones: string[], on: boolean) =>
    setChosen((prev) => {
      const next = new Set(prev);
      phones.forEach((p) => (on ? next.add(p) : next.delete(p)));
      return next;
    });

  return (
    <fieldset className="space-y-phi-2xs">
      <legend className="text-phi-callout font-medium">Send to</legend>
      {loadError && <p role="alert" className="text-phi-callout text-danger">{loadError}</p>}
      {people === null ? (
        <p className="text-phi-callout text-muted-foreground">Loading your contacts…</p>
      ) : people.length > 0 ? (
        <>
          <Input value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => e.key === "Enter" && e.preventDefault()} placeholder="Search leads and buyers" aria-label="Search leads and buyers" className="h-9" />
          <div className="max-h-52 overflow-y-auto rounded-md border">
            {shown.length > 0 && (
              <label className="flex cursor-pointer items-center gap-phi-xs border-b bg-muted/50 px-phi-xs py-phi-2xs text-phi-callout font-medium">
                <input type="checkbox" className="h-4 w-4 accent-primary" checked={allShown} onChange={(e) => toggle(shown.map((p) => p.phone), e.target.checked)} />
                All {shown.length} shown
              </label>
            )}
            {shown.map((p) => (
              <label key={p.phone} className="flex cursor-pointer items-center gap-phi-xs px-phi-xs py-phi-2xs text-phi-callout hover:bg-muted/50">
                <input type="checkbox" className="h-4 w-4 accent-primary" checked={chosen.has(p.phone)} onChange={(e) => toggle([p.phone], e.target.checked)} />
                <span className="min-w-0 flex-1 truncate">{p.name || p.phone}</span>
                <span className="truncate text-muted-foreground">{p.group === "lead" ? "Lead" : "Buyer"}, {p.detail}</span>
              </label>
            ))}
            {!shown.length && <p className="px-phi-xs py-phi-xs text-phi-callout text-muted-foreground">No one matches.</p>}
          </div>
        </>
      ) : null}
      <Label htmlFor="wa-typed" className="block pt-phi-2xs text-phi-callout">Other numbers, one per line</Label>
      <Textarea id="wa-typed" rows={3} value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={"Asha Patil, 9876543210\n9812345678"} />
      <p className="text-phi-label text-muted-foreground">
        Only message people who agreed to hear from you. WhatsApp can ban numbers that send unwanted messages.
        {status.dailyCap ? ` Sent today: ${status.sentToday ?? 0} of ${status.dailyCap}.` : ""}
      </p>
    </fieldset>
  );
}

export function SendingProgress({ id, status, note, onClose }: { id: string; status: WhatsAppStatus; note?: string; onClose: () => void }) {
  const [progress, setProgress] = useState<SendProgress | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      let finished = false;
      try {
        const p = await fetchSendProgress(id);
        if (stopped) return;
        setProgress(p);
        setError(null);
        finished = p.status === "done" || p.status === "cancelled";
      } catch (e) {
        if (!stopped) setError(errorMessage(e));
      }
      if (!stopped && !finished) timer = setTimeout(poll, 3000);
    };
    poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [id]);

  const count = (...s: string[]) => progress?.recipients.filter((r) => s.includes(r.status)).length ?? 0;
  const problems = progress?.recipients.filter((r) => r.status === "failed" || r.status === "skipped") ?? [];
  const over = progress?.status === "done" || progress?.status === "cancelled";
  return (
    <FormDialog
      open
      onClose={onClose}
      title={progress?.status === "done" ? "Sending finished" : progress?.status === "cancelled" ? "Sending stopped" : "Sending on WhatsApp"}
      description={over ? undefined : "You can close this. Messages keep going out in the background, a few seconds apart."}
      error={error}
    >
      <p className="num text-phi-body" role="status">
        {progress ? `${count("sent", "delivered", "read")} of ${progress.total} sent, ${count("pending")} waiting` : "Starting…"}
      </p>
      {note && <p className="text-phi-callout text-muted-foreground">{note}</p>}
      {count("pending") > 0 && status.windowStart && (status.windowStart !== "00:00" || status.windowEnd !== "24:00") && (
        <p className="text-phi-callout text-muted-foreground">Messages only go out between {status.windowStart} and {status.windowEnd}.</p>
      )}
      {problems.length > 0 && (
        <ul className="max-h-48 space-y-phi-3xs overflow-y-auto text-phi-callout">
          {problems.map((r) => (
            <li key={r.phone}>
              <span className="font-medium">{r.name || r.phone}</span> <span className="text-danger">{r.error || r.status}</span>
            </li>
          ))}
        </ul>
      )}
    </FormDialog>
  );
}
