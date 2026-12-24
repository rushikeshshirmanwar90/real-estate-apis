"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AlertTriangle, Download, Link2, MessagesSquare, RefreshCw, Search, Send } from "lucide-react";
import { Button } from "@/components/portal/button";
import { HeatBadge, StageBadge } from "@/components/portal/leads/badges";
import { InviteDialog } from "@/components/portal/leads/invite-dialog";
import { ShareDialog } from "@/components/portal/leads/share-dialog";
import { EmptyState, Metric, MetricStrip, PageHeader, Panel } from "@/components/portal/ui";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { LEAD_STATUSES, type LeadStatus, type LeadSummary } from "@/lib/leads/types";
import { errorMessage } from "@/lib/portal/api";
import { fetchWhatsAppStatus, type WhatsAppStatus } from "@/lib/portal/flats";
import { budgetText, byImportance, dateText, fetchLeads, isFollowUpDue, isUpcoming, leadsCsv, needsYou, phoneText, timeText, visitText, wantsText, type LeadList } from "@/lib/portal/leads";
import { cn } from "@/lib/utils";

type Filter = "All" | "Needs you" | LeadStatus;
const REFRESH_MS = 30_000;

const download = (leads: LeadSummary[]) => {
  const url = URL.createObjectURL(new Blob([leadsCsv(leads)], { type: "text/csv;charset=utf-8" }));
  Object.assign(document.createElement("a"), { href: url, download: `leads-${new Date().toISOString().slice(0, 10)}.csv` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};

export default function LeadsPage() {
  const router = useRouter();
  const [data, setData] = useState<LeadList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [whatsapp, setWhatsapp] = useState<WhatsAppStatus | null>(null);
  const [filter, setFilter] = useState<Filter>("All");
  const [query, setQuery] = useState("");
  const [dialog, setDialog] = useState<"share" | "invite" | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await fetchLeads());
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, []);

  useEffect(() => {
    load();
    fetchWhatsAppStatus().then(setWhatsapp, () => setWhatsapp(null));
    const timer = setInterval(() => document.visibilityState === "visible" && load(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [load]);

  const leads = useMemo(() => data?.leads ?? [], [data]);
  const inFilter = useCallback((l: LeadSummary, f: Filter) => f === "All" || (f === "Needs you" ? needsYou(l) : l.status === f), []);
  const filters = useMemo(
    () => (["All", "Needs you", ...LEAD_STATUSES] as Filter[]).map((f) => ({ f, count: leads.filter((l) => inFilter(l, f)).length })).filter(({ f, count }) => count > 0 || f === "All" || f === filter),
    [leads, filter, inFilter]
  );
  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    const digits = q.replace(/\D/g, "");
    return leads
      .filter((l) => inFilter(l, filter))
      .filter((l) => !q || `${l.name} ${wantsText(l.answers)}`.toLowerCase().includes(q) || (digits.length > 2 && l.phone.includes(digits)))
      .sort(byImportance);
  }, [leads, filter, query, inFilter]);

  const count = (test: (l: LeadSummary) => boolean) => leads.filter(test).length;
  const weekAgo = new Date(Date.now() - 7 * 86_400_000).toISOString();

  const shareButton = (primary: boolean) => (
    <Button variant={primary ? "default" : "outline"} onClick={() => setDialog("share")} disabled={!data}>
      <Link2 /> Get links
    </Button>
  );
  const inviteButton = whatsapp?.enabled && (
    <Button onClick={() => setDialog("invite")}>
      <Send /> Invite on WhatsApp
    </Button>
  );

  return (
    <>
      <PageHeader
        title="Leads"
        description="People looking for a home, what they need, and what to do next."
        actions={
          <>
            {leads.length > 0 && (
              <Button variant="outline" onClick={() => download(visible)} disabled={!visible.length}>
                <Download /> Download
              </Button>
            )}
            {shareButton(!inviteButton && !leads.length)}
            {inviteButton}
          </>
        }
      />

      {error && !data ? (
        <Panel>
          <EmptyState
            icon={AlertTriangle}
            title="Couldn't load your leads"
            description={error}
            action={
              <Button variant="outline" onClick={load}>
                <RefreshCw /> Try again
              </Button>
            }
          />
        </Panel>
      ) : !data ? (
        <div className="space-y-phi-lg" aria-busy="true">
          <Skeleton className="h-[92px] rounded-phi-card" />
          <Skeleton className="h-[360px] rounded-phi-card" />
        </div>
      ) : !leads.length ? (
        <Panel>
          <EmptyState
            icon={MessagesSquare}
            title="No leads yet"
            description={
              data.settings.linkOn
                ? "Share your enquiry link. People who chat with the assistant and leave their number appear here."
                : "Turn on your enquiry page and share its link. An assistant asks visitors their budget and needs, shows them matching flats, and lists them here."
            }
            action={shareButton(true)}
          />
        </Panel>
      ) : (
        <div className="space-y-phi-lg">
          <MetricStrip>
            <Metric label="Needs you" value={count(needsYou)} sub="Calls, visits and follow-ups" />
            <Metric label="Hot leads" value={count((l) => l.heat === "Hot" && l.status !== "Bought")} sub="Ready to visit or buy soon" />
            <Metric label="Upcoming visits" value={count((l) => l.status === "Visit booked" && isUpcoming(l.visit))} sub="Requested by leads" />
            <Metric label="New this week" value={count((l) => l.createdAt >= weekAgo)} sub={data.unfinished ? `${data.unfinished} more left no number` : `of ${leads.length} leads`} />
          </MetricStrip>

          <div className="space-y-phi-xs">
            <div className="flex flex-col gap-phi-2xs lg:flex-row lg:items-center">
              <div className="flex gap-phi-3xs overflow-x-auto rounded-md border bg-muted/60 p-phi-3xs">
                {filters.map(({ f, count: n }) => (
                  <button
                    key={f}
                    onClick={() => setFilter(f)}
                    aria-pressed={filter === f}
                    className={cn(
                      "flex h-7 items-center gap-phi-2xs whitespace-nowrap rounded px-phi-xs text-phi-callout font-medium transition-colors",
                      filter === f ? "bg-surface text-foreground shadow-phi-sm" : "text-muted-foreground hover:text-foreground"
                    )}
                  >
                    {f}
                    <span className="num text-phi-label text-muted-foreground">{n}</span>
                  </button>
                ))}
              </div>
              <div className="relative lg:ml-auto lg:w-64">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Name, number or type" aria-label="Search leads" className="p-field-sm pl-8" />
              </div>
            </div>

            <div className="overflow-hidden rounded-phi-card border bg-card shadow-phi-sm">
              <div className="scroll-thin overflow-x-auto">
                <table className="w-full min-w-[760px] text-phi-body">
                  <thead className="bg-muted/50">
                    <tr className="border-b text-left text-phi-label text-muted-foreground">
                      <th className="px-phi-md py-phi-xs font-medium">Lead</th>
                      <th className="px-phi-xs py-phi-xs font-medium">Looking for</th>
                      <th className="px-phi-xs py-phi-xs font-medium">Budget</th>
                      <th className="px-phi-xs py-phi-xs font-medium">Stage</th>
                      <th className="px-phi-xs py-phi-xs font-medium">Interest</th>
                      <th className="px-phi-xs py-phi-xs font-medium">Next step</th>
                      <th className="px-phi-md py-phi-xs font-medium">Last message</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visible.map((l) => (
                      <tr key={l._id} onClick={() => router.push(`/portal/leads/${l._id}`)} className="cursor-pointer border-b transition-colors last:border-0 hover:bg-muted/40">
                        <td className="px-phi-md py-phi-xs">
                          <Link href={`/portal/leads/${l._id}`} onClick={(e) => e.stopPropagation()} className="font-medium hover:text-primary">{l.name || phoneText(l.phone)}</Link>
                          <p className="num text-phi-label text-muted-foreground">{l.name ? `${phoneText(l.phone)}, ` : ""}{l.channel === "web" ? "enquiry page" : "WhatsApp"}</p>
                        </td>
                        <td className="px-phi-xs py-phi-xs">{wantsText(l.answers) || <span className="text-muted-foreground">Not said</span>}</td>
                        <td className="num whitespace-nowrap px-phi-xs py-phi-xs">{budgetText(l.answers) || <span className="text-muted-foreground">Not said</span>}</td>
                        <td className="px-phi-xs py-phi-xs"><StageBadge status={l.status} /></td>
                        <td className="px-phi-xs py-phi-xs"><HeatBadge heat={l.heat} /></td>
                        <td className="px-phi-xs py-phi-xs text-phi-callout">
                          {l.status === "Visit booked" && isUpcoming(l.visit)
                            ? <span className={cn(l.needsTeam && "font-medium")}>{l.needsTeam ? "Confirm visit: " : "Visit: "}{visitText(l.visit)}</span>
                            : isFollowUpDue(l)
                              ? <span className="font-medium">Follow up now</span>
                              : l.needsTeam
                                ? <span className="font-medium">{l.status === "Call requested" ? "Call them" : "Read their message"}</span>
                                : l.followUpAt
                                  ? `Follow up ${dateText(l.followUpAt)}`
                                  : <span className="text-muted-foreground">Nothing now</span>}
                        </td>
                        <td className="num whitespace-nowrap px-phi-md py-phi-xs text-phi-callout text-muted-foreground">{timeText(l.lastAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {!visible.length && <p className="px-phi-md py-phi-lg text-center text-phi-callout text-muted-foreground">No leads match.</p>}
            </div>
            {error && <p role="alert" className="text-phi-callout text-danger">{error}</p>}
          </div>
        </div>
      )}

      {dialog === "share" && data && <ShareDialog settings={data.settings} whatsapp={whatsapp} onChange={(settings) => setData((d) => d && { ...d, settings })} onClose={() => setDialog(null)} />}
      {dialog === "invite" && whatsapp && <InviteDialog status={whatsapp} onSent={load} onClose={() => setDialog(null)} />}
    </>
  );
}
