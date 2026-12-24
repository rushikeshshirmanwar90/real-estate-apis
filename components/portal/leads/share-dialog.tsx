"use client";

import { useId, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { Button } from "@/components/portal/button";
import { FormDialog } from "@/components/portal/flats/parts";
import { Notice } from "@/components/portal/ui";
import { Input } from "@/components/ui/input";
import type { LeadSettingsView } from "@/lib/leads/types";
import { errorMessage } from "@/lib/portal/api";
import type { WhatsAppStatus } from "@/lib/portal/flats";
import { updateLeadSettings } from "@/lib/portal/leads";

function LinkRow({ label, url }: { label: string; url: string }) {
  const field = useRef<HTMLInputElement>(null);
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    field.current?.select();
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      /* not allowed here: the link stays selected, ready for Ctrl+C */
    }
  };
  return (
    <div className="flex gap-phi-2xs">
      <Input ref={field} readOnly value={url} aria-label={label} onFocus={(e) => e.target.select()} className="h-9 flex-1" />
      <Button type="button" variant="outline" onClick={copy}>
        {copied ? <Check /> : <Copy />} {copied ? "Copied" : "Copy"}
      </Button>
    </div>
  );
}

function Toggle({ label, hint, checked, onChange, disabled }: { label: string; hint: string; checked: boolean; onChange: (on: boolean) => void; disabled: boolean }) {
  const id = useId();
  return (
    <div className="flex gap-phi-xs">
      <input id={id} type="checkbox" className="mt-[0.2em] h-4 w-4 shrink-0 accent-primary" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <div className="text-phi-callout">
        <label htmlFor={id} className="font-medium">{label}</label>
        <p className="text-muted-foreground [line-height:1.5]">{hint}</p>
      </div>
    </div>
  );
}

export function ShareDialog({ settings, whatsapp, onChange, onClose }: { settings: LeadSettingsView; whatsapp: WhatsAppStatus | null; onChange: (s: LeadSettingsView) => void; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const page = `${window.location.origin}/enquiry/${settings.code}`;
  const chat = whatsapp?.number ? `https://wa.me/${whatsapp.number}?text=${encodeURIComponent(`Hi, I'm looking for a home. (Code: ${settings.code})`)}` : null;

  const change = async (changes: Partial<LeadSettingsView>) => {
    setBusy(true);
    setError(null);
    try {
      onChange(await updateLeadSettings(changes));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <FormDialog open wide onClose={onClose} title="Links for new leads" description="Put these on your website, Instagram, ads and brochures. The assistant asks what people need and shows them flats that fit." error={error}>
      <section className="space-y-phi-xs">
        <Toggle
          label="Enquiry page"
          hint="Anyone with the link can chat and see your available flats with their prices and photos. Booked and reserved flats are never shown."
          checked={settings.linkOn}
          disabled={busy}
          onChange={(linkOn) => change({ linkOn })}
        />
        {settings.linkOn && (
          <>
            <LinkRow label="Enquiry page link" url={page} />
            <a href={page} target="_blank" rel="noreferrer" className="inline-block text-phi-callout font-medium text-primary underline-offset-2 hover:underline">Open the page</a>
          </>
        )}
      </section>

      {whatsapp?.enabled && (
        <section className="space-y-phi-xs border-t pt-phi-md">
          <Toggle
            label="Answer on WhatsApp automatically"
            hint="Only people you invite, or who use the WhatsApp link below, get automatic answers. It stops for a person when you reply to them from your phone."
            checked={settings.botOn}
            disabled={busy}
            onChange={(botOn) => change({ botOn })}
          />
          {!whatsapp.repliesReady && <Notice tone="warning">WhatsApp replies can&apos;t arrive yet. Set APP_PUBLIC_URL and PORTAL_URL in WA Hub, then click Connect there.</Notice>}
          {chat ? <LinkRow label="WhatsApp link" url={chat} /> : <p className="text-phi-callout text-muted-foreground">{whatsapp.error || "The WhatsApp link appears here once WhatsApp is connected in WA Hub."}</p>}
        </section>
      )}
    </FormDialog>
  );
}
