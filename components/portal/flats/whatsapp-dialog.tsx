"use client";
/* eslint-disable @next/next/no-img-element -- project photos can live on any host the app used */

import { useMemo, useState } from "react";
import { FormDialog } from "@/components/portal/flats/parts";
import { RecipientPicker, SendingProgress, useRecipients } from "@/components/portal/flats/whatsapp-parts";
import { Notice } from "@/components/portal/ui";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { errorMessage } from "@/lib/portal/api";
import { sendFlats, type BuildingDetail, type WhatsAppStatus } from "@/lib/portal/flats";
import { MAX_CAPTION, MAX_MESSAGE, flatMessage, unitStatus, type Floor, type Unit } from "@/lib/utils/flats";
import { cn } from "@/lib/utils";

export function WhatsAppDialog({
  building,
  picked,
  status,
  onClose,
}: {
  building: BuildingDetail;
  picked: { floor: Floor; unit: Unit }[];
  status: WhatsAppStatus;
  onClose: () => void;
}) {
  // Made once per dialog, so pressing Send again after a lost connection can't send twice
  const [requestId] = useState(() => crypto.randomUUID());
  const photos = useMemo(
    () => [...new Set([...picked.flatMap((p) => p.unit.images ?? []), ...building.images, ...building.project.images])].filter((u) => u.startsWith("https://")).slice(0, 12),
    [picked, building]
  );
  const [message, setMessage] = useState(() => flatMessage(building.project, building, picked));
  const [imageUrl, setImageUrl] = useState<string | null>(picked.length === 1 ? photos[0] ?? null : null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sendId, setSendId] = useState<string | null>(null);
  const picker = useRecipients();
  const { recipients } = picker;

  const limit = imageUrl ? MAX_CAPTION : MAX_MESSAGE;
  const taken = picked.filter((p) => unitStatus(p.unit) !== "Available");

  const send = async () => {
    if (picker.problem) return setError(picker.problem);
    if (message.trim().length > limit) return setError(`Shorten the message to ${limit} characters${imageUrl ? ", or send it without a photo" : ""}.`);
    setBusy(true);
    setError(null);
    try {
      setSendId((await sendFlats({ requestId, buildingId: building._id, unitIds: picked.map((p) => p.unit._id), message, imageUrl, recipients })).id);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  if (sendId) return <SendingProgress id={sendId} status={status} onClose={onClose} />;

  return (
    <FormDialog
      open wide
      onClose={onClose}
      title={`Send ${picked.length === 1 ? `flat ${picked[0].unit.unitNumber}` : `${picked.length} flats`} on WhatsApp`}
      submitLabel={recipients.length ? `Send to ${recipients.length} ${recipients.length === 1 ? "person" : "people"}` : "Send"}
      onSubmit={send}
      busy={busy}
      disabled={!recipients.length || !message.trim() || !status.connected}
      error={error}
    >
      {!status.connected && <Notice tone="danger">{status.error || "WhatsApp isn't connected. Open WA Hub and scan the QR code, then reload this page."}</Notice>}
      {taken.length > 0 && (
        <Notice tone="warning">Not available: {taken.map((p) => `${p.unit.unitNumber} (${unitStatus(p.unit).toLowerCase()})`).join(", ")}.</Notice>
      )}

      <div className="space-y-phi-2xs">
        <Label htmlFor="wa-message" className="text-phi-callout font-medium">Message</Label>
        <Textarea id="wa-message" rows={11} value={message} onChange={(e) => setMessage(e.target.value)} />
        <p className={cn("text-phi-label", message.length > limit ? "text-danger" : "text-muted-foreground")}>
          <span className="num">{message.length} of {limit}</span> characters. {"{{name}}"} becomes each person&apos;s name.
        </p>
      </div>

      {photos.length > 0 && (
        <fieldset className="space-y-phi-2xs">
          <legend className="text-phi-callout font-medium">Photo</legend>
          <div className="flex flex-wrap gap-phi-2xs">
            <button type="button" aria-pressed={!imageUrl} onClick={() => setImageUrl(null)} className={cn("h-14 rounded-md border px-phi-xs text-phi-callout", !imageUrl && "border-ring ring-2 ring-ring")}>
              No photo
            </button>
            {photos.map((src, i) => (
              <button key={src} type="button" aria-label={`Photo ${i + 1}`} aria-pressed={imageUrl === src} onClick={() => setImageUrl(src)} className={cn("h-14 w-20 overflow-hidden rounded-md border", imageUrl === src && "ring-2 ring-ring")}>
                <img src={src} alt="" className="h-full w-full object-cover" />
              </button>
            ))}
          </div>
        </fieldset>
      )}

      <RecipientPicker state={picker} status={status} />
    </FormDialog>
  );
}
