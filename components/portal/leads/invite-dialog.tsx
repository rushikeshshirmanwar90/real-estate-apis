"use client";

import { useEffect, useState } from "react";
import { SelectField, FormDialog } from "@/components/portal/flats/parts";
import { RecipientPicker, SendingProgress, useRecipients } from "@/components/portal/flats/whatsapp-parts";
import { Notice } from "@/components/portal/ui";
import { ChatText } from "@/components/leads/messages";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { LANGS, type InviteText, type Lang } from "@/lib/leads/types";
import { errorMessage } from "@/lib/portal/api";
import type { WhatsAppStatus } from "@/lib/portal/flats";
import { fetchInviteTexts, inviteLeads } from "@/lib/portal/leads";

export function InviteDialog({ status, onSent, onClose }: { status: WhatsAppStatus; onSent: () => void; onClose: () => void }) {
  // Made once per dialog, so pressing Send again after a lost connection can't send twice
  const [requestId] = useState(() => crypto.randomUUID());
  const [texts, setTexts] = useState<Record<Lang, InviteText> | null>(null);
  const [lang, setLang] = useState<Lang>("en");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<{ id: string; leftOut: number } | null>(null);
  const picker = useRecipients();
  const { recipients } = picker;

  useEffect(() => {
    fetchInviteTexts()
      .then((t) => {
        setTexts(t);
        setMessage(t.en.message);
      })
      .catch((e) => setError(errorMessage(e)));
  }, []);

  const pickLanguage = (label: string) => {
    const next = (Object.keys(LANGS) as Lang[]).find((l) => LANGS[l] === label)!;
    // Keep what the owner wrote; only swap the suggested text
    if (texts && message === texts[lang].message) setMessage(texts[next].message);
    setLang(next);
  };

  const send = async () => {
    if (picker.problem) return setError(picker.problem);
    setBusy(true);
    setError(null);
    try {
      setSent(await inviteLeads({ requestId, lang, message, recipients }));
      onSent();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  if (sent) {
    return (
      <SendingProgress
        id={sent.id}
        status={status}
        onClose={onClose}
        note={sent.leftOut ? `${sent.leftOut} left out: already a lead, said no, opted out, not a valid number, or invited in the last 7 days.` : undefined}
      />
    );
  }

  return (
    <FormDialog
      open wide
      onClose={onClose}
      title="Invite people on WhatsApp"
      description="Asks whether they want a home. When they answer, the assistant asks their budget and shows matching flats."
      submitLabel={recipients.length ? `Send to ${recipients.length} ${recipients.length === 1 ? "person" : "people"}` : "Send"}
      onSubmit={send}
      busy={busy}
      disabled={!recipients.length || !message.trim() || !texts || !status.connected}
      error={error}
    >
      {!status.connected ? (
        <Notice tone="danger">{status.error || "WhatsApp isn't connected. Open WA Hub and scan the QR code, then reload this page."}</Notice>
      ) : (
        !status.repliesReady && <Notice tone="warning">Messages will go out, but answers won&apos;t be read automatically yet. Set APP_PUBLIC_URL and PORTAL_URL in WA Hub, then click Connect there.</Notice>
      )}
      <SelectField label="Language" value={LANGS[lang]} onChange={pickLanguage} options={Object.values(LANGS)} className="max-w-48" />
      <div className="space-y-phi-2xs">
        <Label htmlFor="invite-message" className="text-phi-callout font-medium">Message</Label>
        <Textarea id="invite-message" rows={5} value={message} onChange={(e) => setMessage(e.target.value)} maxLength={3000} />
        <p className="text-phi-label text-muted-foreground">{"{{name}}"} becomes each person&apos;s name. This is added below your message:</p>
        {texts && (
          <p className="whitespace-pre-line rounded-md border bg-muted/50 px-phi-xs py-phi-2xs text-phi-callout">
            <ChatText text={texts[lang].choices} />
          </p>
        )}
      </div>
      <RecipientPicker state={picker} status={status} />
    </FormDialog>
  );
}
