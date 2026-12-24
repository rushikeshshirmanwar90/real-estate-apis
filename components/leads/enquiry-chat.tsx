"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { SendHorizontal } from "lucide-react";
import { Bubble } from "@/components/leads/messages";
import { Button } from "@/components/portal/button";
import { CompanyLogo } from "@/components/portal/company-logo";
import { Notice } from "@/components/portal/ui";
import { Input } from "@/components/ui/input";
import { PAGE_WORDS } from "@/lib/leads/text";
import { LANGS, type ChatMessage, type Lang } from "@/lib/leads/types";
import type { Reply } from "@/lib/leads/engine";
import { apiRequest, errorMessage } from "@/lib/portal/api";

// The public enquiry chat. The questions come from the server (lib/leads/engine.ts);
// this only shows them. A reload in the same tab carries on where it was.

interface Opening {
  session: string;
  lang: Lang;
  started: boolean;
  messages: ChatMessage[];
}

const LANGUAGE_KEYWORD: Record<Lang, string> = { en: "ENGLISH", hi: "HINDI", mr: "MARATHI" };

const saved = (key: string) => {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
};

export function EnquiryChat({ code, company }: { code: string; company: { name: string; logo: string } }) {
  const [lang, setLang] = useState<Lang>("en");
  const [session, setSession] = useState<string | null>(null);
  const [started, setStarted] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<{ error: string; retry: () => void } | null>(null);
  const lastMine = useRef<HTMLDivElement>(null);
  const storeKey = `xsite_enquiry_${code}`;
  const words = PAGE_WORDS[lang];

  const open = useCallback(
    async (language: Lang) => {
      setFailed(null);
      const known = saved(storeKey);
      try {
        const res = await fetch(`/api/public/enquiry/${code}?lang=${language}`, { cache: "no-store", headers: known ? { "x-enquiry-session": known } : {} });
        const json = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(json.message || "Something went wrong. Please try again.");
        const data = json.data as Opening;
        setSession(data.session);
        setLang(data.lang);
        setStarted(data.started);
        setMessages(data.messages);
      } catch (e) {
        setFailed({ error: e instanceof TypeError ? "Can't reach the server. Check your connection." : errorMessage(e), retry: () => open(language) });
      }
    },
    [code, storeKey]
  );

  useEffect(() => {
    const first = navigator.language.slice(0, 2);
    open(first in LANGS ? (first as Lang) : "en");
  }, [open]);

  // Bring the visitor's own message to the top, so a long answer is read from its start
  useEffect(() => {
    lastMine.current?.scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }, [messages]);

  const deliver = async (text: string, messageId: string, quiet: boolean) => {
    setBusy(true);
    setFailed(null);
    try {
      const { data } = await apiRequest<{ data: { replies: Reply[] } }>(`/api/public/enquiry/${code}`, { method: "POST", auth: false, body: { session, messageId, text, lang } });
      try {
        sessionStorage.setItem(storeKey, session!);
      } catch {
        /* private mode: the chat lasts until reload */
      }
      setStarted(true);
      setMessages((m) => [...m, ...data.replies.map((r): ChatMessage => ({ at: new Date().toISOString(), from: "bot", ...r }))]);
    } catch (e) {
      // The same messageId, so trying again never counts twice
      setFailed({ error: errorMessage(e), retry: () => deliver(text, messageId, quiet) });
    } finally {
      setBusy(false);
    }
  };

  const say = (text: string, quiet = false) => {
    if (!text.trim() || busy || !session || failed) return;
    if (!quiet) setMessages((m) => [...m, { at: new Date().toISOString(), from: "lead", text: text.trim() }]);
    setDraft("");
    void deliver(text.trim(), `${Date.now()}-${Math.random().toString(36).slice(2)}`, quiet);
  };

  const changeLanguage = (next: Lang) => {
    if (next === lang || busy) return;
    setLang(next);
    if (started) say(LANGUAGE_KEYWORD[next], true);
    else open(next);
  };

  const last = messages.at(-1);
  const mineAt = messages.findLastIndex((m) => m.from === "lead");

  return (
    <div className="mx-auto flex min-h-dvh max-w-2xl flex-col bg-surface sm:border-x sm:border-separator">
      <header className="sticky top-0 z-10 flex items-center gap-phi-xs border-b border-separator bg-surface px-phi-md py-phi-xs">
        <CompanyLogo src={company.logo} name={company.name} size="sm" />
        <h1 className="min-w-0 flex-1 truncate text-phi-heading font-semibold">{company.name}</h1>
        <label className="shrink-0 text-phi-callout">
          <span className="sr-only">{words.language}</span>
          <select value={lang} onChange={(e) => changeLanguage(e.target.value as Lang)} className="h-10 rounded-md border bg-surface px-phi-2xs">
            {Object.entries(LANGS).map(([k, label]) => (
              <option key={k} value={k}>{label}</option>
            ))}
          </select>
        </label>
      </header>

      <main role="log" aria-live="polite" aria-busy={busy} className="flex-1 space-y-phi-xs px-phi-md py-phi-lg" lang={lang}>
        {messages.map((m, i) => (
          <div key={i} ref={i === mineAt ? lastMine : undefined} className="scroll-mt-20">
            <Bubble message={m} mine={m.from === "lead"} />
          </div>
        ))}
        {last?.from === "lead" && !failed && <p className="text-right text-phi-label text-muted-foreground">{busy ? `${words.waiting}…` : words.sent}</p>}
        {last?.from === "bot" && last.options && (
          <div className="flex flex-col items-start gap-phi-2xs pt-phi-3xs">
            {last.options.map((o) => (
              <button
                key={o}
                type="button"
                disabled={busy}
                onClick={() => say(o)}
                className="state-layer min-h-11 rounded-xl border border-primary bg-surface px-phi-md py-phi-2xs text-left text-phi-body font-medium text-primary disabled:opacity-50"
              >
                {o}
              </button>
            ))}
          </div>
        )}
        {failed && (
          <Notice tone="danger">
            {failed.error}{" "}
            <button type="button" onClick={failed.retry} className="font-medium underline underline-offset-2">{words.again}</button>
          </Notice>
        )}
      </main>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          say(draft);
        }}
        className="sticky bottom-0 flex gap-phi-2xs border-t border-separator bg-surface px-phi-md py-phi-xs"
      >
        <Input value={draft} onChange={(e) => setDraft(e.target.value)} maxLength={500} placeholder={words.typeHere} aria-label={words.typeHere} autoComplete="off" className="h-11 flex-1 text-base" />
        <Button type="submit" size="icon" className="h-11 w-11" aria-label={words.send} disabled={busy || !draft.trim() || !session || !!failed}>
          <SendHorizontal />
        </Button>
      </form>
    </div>
  );
}
