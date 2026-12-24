"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { AlertTriangle, MessageCircle, Phone, RefreshCw, Trash2 } from "lucide-react";
import { Bubble } from "@/components/leads/messages";
import { Button } from "@/components/portal/button";
import { FormDialog, SelectField, TextField } from "@/components/portal/flats/parts";
import { HeatBadge, StageBadge } from "@/components/portal/leads/badges";
import { useBreadcrumb } from "@/components/portal/portal-provider";
import { DetailList, EmptyState, Notice, PageHeader, Panel } from "@/components/portal/ui";
import { errorToast, successToast } from "@/components/toasts";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { LANGS, LEAD_STATUSES, TIMELINE_LABEL, type LeadStatus } from "@/lib/leads/types";
import { errorMessage } from "@/lib/portal/api";
import { budgetText, dateText, deleteLead, fetchLead, fullPhone, isFollowUpDue, phoneText, timeText, updateLead, visitText, type LeadChanges, type LeadPage } from "@/lib/portal/leads";
import { formatPrice } from "@/lib/utils/flats";

const NOT_SAID = <span className="font-normal text-muted-foreground">Not said</span>;
const isoDay = (d: string) => new Date(new Date(d).getTime() + 5.5 * 3_600_000).toISOString().slice(0, 10);

export default function LeadDetailPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const [page, setPage] = useState<LeadPage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState<{ busy: boolean; error: string | null } | null>(null);
  const log = useRef<HTMLDivElement>(null);
  const lead = page?.lead;
  useBreadcrumb(lead && (lead.name || phoneText(lead.phone)));

  const load = useCallback(async () => {
    setError(null);
    try {
      const p = await fetchLead(id);
      setPage(p);
      setNotes(p.lead.notes);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [id]);
  useEffect(() => {
    load();
  }, [load]);

  // Open the conversation at its latest message
  const total = lead?.messages.length;
  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [total]);

  const change = async (changes: LeadChanges, done: string) => {
    setBusy(true);
    try {
      const updated = await updateLead(id, changes);
      setPage((p) => p && { ...p, lead: updated });
      successToast(done);
    } catch (e) {
      errorToast(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    setDeleting({ busy: true, error: null });
    try {
      await deleteLead(id);
      successToast("Lead deleted");
      router.replace("/portal/leads");
    } catch (e) {
      setDeleting({ busy: false, error: errorMessage(e) });
    }
  };

  if (error) {
    return (
      <Panel>
        <EmptyState
          icon={AlertTriangle}
          title="Couldn't open this lead"
          description={error}
          action={
            <Button variant="outline" onClick={load}>
              <RefreshCw /> Try again
            </Button>
          }
        />
      </Panel>
    );
  }
  if (!page || !lead) {
    return (
      <div className="space-y-phi-lg" aria-busy="true">
        <Skeleton className="h-16 rounded-phi-card" />
        <Skeleton className="h-[420px] rounded-phi-card" />
      </div>
    );
  }

  const a = lead.answers;
  const name = lead.name || phoneText(lead.phone);
  const due = isFollowUpDue(lead);
  return (
    <>
      <PageHeader
        title={name}
        description={`${lead.name ? `${phoneText(lead.phone)}. ` : ""}Came from ${lead.channel === "web" ? "the enquiry page" : "WhatsApp"} on ${dateText(lead.createdAt)}, in ${LANGS[lead.lang]}.`}
        back={{ href: "/portal/leads", label: "Leads" }}
        actions={
          <>
            <Button variant="outline" size="icon" aria-label="Delete lead" title="Delete lead" onClick={() => setDeleting({ busy: false, error: null })}>
              <Trash2 />
            </Button>
            <Button asChild variant="outline">
              <a href={`https://wa.me/${fullPhone(lead.phone)}`} target="_blank" rel="noreferrer">
                <MessageCircle /> WhatsApp
              </a>
            </Button>
            <Button asChild>
              <a href={`tel:+${fullPhone(lead.phone)}`}>
                <Phone /> Call
              </a>
            </Button>
          </>
        }
      >
        <div className="mt-phi-2xs flex gap-phi-2xs">
          <StageBadge status={lead.status} />
          <HeatBadge heat={lead.heat} />
        </div>
      </PageHeader>

      {(lead.needsTeam || due) && (
        <Notice tone="warning" className="mb-phi-lg items-center">
          <div className="flex flex-wrap items-center gap-x-phi-md gap-y-phi-2xs">
            <span>
              {due && !lead.needsTeam
                ? "They asked you to check again about now."
                : lead.status === "Visit booked" && lead.visit
                  ? `Confirm the visit: ${lead.visit.flat}, ${visitText(lead.visit)}.`
                  : lead.status === "Call requested"
                    ? "They want someone to call them."
                    : "They need an answer from your team. See the conversation."}
            </span>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => change({ handled: true, ...(due && { followUpAt: null }) }, "Marked as done")}>
              Mark as done
            </Button>
          </div>
        </Notice>
      )}

      <div className="grid items-start gap-phi-lg lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
        <Panel
          title="Conversation"
          className="order-last lg:order-none"
          bodyClassName="p-0"
          footer={
            lead.channel === "whatsapp" && (
              <label className="flex items-center gap-phi-xs text-phi-callout">
                <input type="checkbox" className="h-4 w-4 accent-primary" checked={lead.botOn} disabled={busy} onChange={(e) => change({ botOn: e.target.checked }, e.target.checked ? "Automatic answers are on" : "Automatic answers are off")} />
                Answer this person automatically
              </label>
            )
          }
        >
          <div ref={log} tabIndex={0} aria-label="Messages" className="scroll-thin max-h-[640px] space-y-phi-xs overflow-y-auto bg-muted/30 px-phi-md py-phi-md">
            {lead.messages.map((m, i) => (
              <Bubble key={i} message={m} mine={m.from === "bot"}>
                {m.options && (
                  <ol className="mt-phi-3xs list-inside list-decimal">
                    {m.options.map((o) => (
                      <li key={o}>{o}</li>
                    ))}
                  </ol>
                )}
                <span className="num mt-phi-3xs block text-phi-caption opacity-75">{timeText(String(m.at))}</span>
              </Bubble>
            ))}
          </div>
        </Panel>

        <div className="space-y-phi-lg">
          <Panel title="What they want">
            <DetailList
              items={[
                { label: "Type", value: a.type === "Any" ? "Any type" : a.type || NOT_SAID },
                { label: "Budget", value: budgetText(a) || NOT_SAID },
                { label: "Project", value: a.projectName || (a.projectId === "any" ? "Any" : NOT_SAID) },
                { label: "Buying", value: a.timeline ? TIMELINE_LABEL[a.timeline] : NOT_SAID },
                { label: "Home loan help", value: a.loan === undefined ? NOT_SAID : a.loan ? "Yes" : "No" },
                ...(lead.visit ? [{ label: "Visit", value: `${lead.visit.flat}, ${visitText(lead.visit)}` }] : []),
              ]}
            />
          </Panel>

          {page.matches.length > 0 && (
            <Panel title={page.exact ? "Flats that fit" : "Closest flats"} description="For sale right now" bodyClassName="p-0">
              <ul className="divide-y divide-separator">
                {page.matches.map((f) => (
                  <li key={f.id}>
                    <Link href={`/portal/projects/${f.projectId}/buildings/${f.buildingId}`} className="flex items-center justify-between gap-phi-md px-phi-md py-phi-xs text-phi-callout hover:bg-muted/40">
                      <span className="min-w-0">
                        <span className="block truncate font-medium">{f.number}, {f.building}</span>
                        <span className="block truncate text-muted-foreground">{f.type}, {f.area.toLocaleString("en-IN")} sq ft, {f.projectName}</span>
                      </span>
                      <span className="num shrink-0 font-medium">{f.price ? formatPrice(f.price) : "No price"}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            </Panel>
          )}

          <Panel title="Your side">
            <div className="space-y-phi-md">
              <SelectField label="Stage" value={lead.status} onChange={(v) => change({ status: v as LeadStatus }, `Stage changed to ${v}`)} options={LEAD_STATUSES} disabled={busy} />
              <TextField
                label="Follow up on"
                type="date"
                value={lead.followUpAt ? isoDay(lead.followUpAt) : ""}
                onChange={(v) => change({ followUpAt: v || null }, v ? "Follow-up date saved" : "Follow-up date removed")}
                disabled={busy}
              />
              <div className="space-y-phi-2xs">
                <label htmlFor="lead-notes" className="text-phi-callout font-medium">Notes</label>
                <Textarea id="lead-notes" rows={4} maxLength={5000} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Only your team sees these" />
                {notes !== lead.notes && (
                  <Button size="sm" disabled={busy} onClick={() => change({ notes }, "Notes saved")}>
                    Save notes
                  </Button>
                )}
              </div>
            </div>
          </Panel>
        </div>
      </div>

      <FormDialog
        open={!!deleting}
        onClose={() => setDeleting(null)}
        title={`Delete ${name}?`}
        description="Their answers, conversation and your notes are deleted for good."
        submitLabel="Delete"
        destructive
        onSubmit={remove}
        busy={deleting?.busy}
        error={deleting?.error}
      />
    </>
  );
}
