"use client";

import { useMemo, useState } from "react";
import { Receipt } from "lucide-react";
import { EmptyState, Meter, Notice, Panel } from "@/components/portal/ui";
import { formatDate, formatINR, type CostEntry, type Project } from "@/lib/portal/projects";
import { cn } from "@/lib/utils";

type Tab = "materials" | "labour" | "other";

const amountOf = (tab: Tab, e: CostEntry) => (tab === "other" ? e.amount : e.totalCost) || 0;
const dateOf = (e: CostEntry) => e.addedAt || e.createdAt;

const CATEGORIES: { key: Tab; label: string; swatch: string }[] = [
  { key: "materials", label: "Materials used", swatch: "bg-primary" },
  { key: "labour", label: "Labour", swatch: "bg-brand-500" },
  { key: "other", label: "Other costs", swatch: "bg-label-tertiary" },
];

/** Read-only view of what the team has recorded against the project in the Xsite app. */
export function CostsPanel({ project }: { project: Project }) {
  const [tab, setTab] = useState<Tab>("materials");

  const lists = useMemo<Record<Tab, CostEntry[]>>(
    () => ({ materials: project.MaterialUsed ?? [], labour: project.Labors ?? [], other: project.OtherCosts ?? [] }),
    [project]
  );
  const totals = useMemo(
    () => ({
      materials: lists.materials.reduce((n, e) => n + amountOf("materials", e), 0),
      labour: lists.labour.reduce((n, e) => n + amountOf("labour", e), 0),
      other: lists.other.reduce((n, e) => n + amountOf("other", e), 0),
    }),
    [lists]
  );
  const rows = useMemo(() => lists[tab].slice().sort((a, b) => new Date(dateOf(b) ?? 0).getTime() - new Date(dateOf(a) ?? 0).getTime()), [lists, tab]);

  const recorded = totals.materials + totals.labour + totals.other;
  const budget = project.budget || 0;
  const spent = project.spent || 0;
  const ratio = budget > 0 ? spent / budget : 0;

  return (
    <div className="space-y-phi-lg">
      {ratio > 1 && <Notice tone="danger">This project is over budget by {formatINR(spent - budget)}.</Notice>}

      <div className="grid gap-phi-lg lg:grid-cols-[minmax(0,1.618fr)_minmax(0,1fr)]">
        <Panel title="Budget" description="Spending is tracked from materials and equipment recorded in the app.">
          <div className="flex items-end justify-between gap-phi-md">
            <div>
              <p className="text-phi-callout text-muted-foreground">Spent to date</p>
              <p className={cn("num mt-phi-3xs text-phi-title1 font-semibold", ratio > 1 && "text-danger")}>{formatINR(spent)}</p>
            </div>
            {budget > 0 && (
              <p className="num text-right text-phi-callout text-muted-foreground">
                <span className="block text-phi-heading font-semibold text-foreground">{Math.round(ratio * 100)}%</span>
                of {formatINR(budget)}
              </p>
            )}
          </div>
          {budget > 0 ? (
            <>
              <Meter value={ratio * 100} tone={ratio > 1 ? "red" : ratio > 0.85 ? "amber" : "brand"} className="mt-phi-md h-2" />
              <p className="num mt-phi-2xs text-phi-label text-muted-foreground">
                {ratio > 1 ? `${formatINR(spent - budget)} over budget` : `${formatINR(budget - spent)} remaining`}
              </p>
            </>
          ) : (
            <p className="mt-phi-md text-phi-callout text-muted-foreground">No budget set. Add one from Edit project to track spending against it.</p>
          )}
        </Panel>

        <Panel title="Recorded costs" description="Entries your team has logged against this project.">
          <p className="num text-phi-title1 font-semibold">{formatINR(recorded)}</p>
          <div className="mt-phi-md flex h-2 gap-phi-3xs overflow-hidden rounded-full bg-fill">
            {recorded > 0 &&
              CATEGORIES.map((c) => (
                <div key={c.key} className={c.swatch} style={{ width: `${(totals[c.key] / recorded) * 100}%` }} title={c.label} />
              ))}
          </div>
          <ul className="mt-phi-md grid gap-phi-2xs text-phi-callout sm:grid-cols-3">
            {CATEGORIES.map((c) => (
              <li key={c.key}>
                <span className="flex items-center gap-phi-2xs text-muted-foreground">
                  <span className={cn("h-2 w-2 rounded-sm", c.swatch)} />
                  {c.label}
                </span>
                <span className="num mt-phi-3xs block pl-phi-md font-medium">{formatINR(totals[c.key], true)}</span>
              </li>
            ))}
          </ul>
        </Panel>
      </div>

      <Panel bodyClassName="p-0">
        <div className="flex gap-phi-md overflow-x-auto border-b px-phi-md">
          {CATEGORIES.map(({ key, label }) => (
            <button
              key={key}
              onClick={() => setTab(key)}
              aria-pressed={tab === key}
              className={cn(
                "-mb-px flex items-center gap-phi-2xs whitespace-nowrap border-b-2 py-phi-xs text-phi-callout font-medium transition-colors",
                tab === key ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground"
              )}
            >
              {label}
              <span className="num rounded bg-muted px-phi-2xs py-px text-phi-caption text-muted-foreground">{lists[key].length}</span>
            </button>
          ))}
        </div>

        {rows.length === 0 ? (
          <EmptyState icon={Receipt} title="Nothing recorded yet" description="Entries your team adds in the Xsite app appear here." className="py-phi-xl" />
        ) : (
          <div className="scroll-thin overflow-x-auto">
            <table className="w-full min-w-[560px] text-phi-body">
              <thead className="bg-muted/50">
                <tr className="border-b text-left text-phi-label text-muted-foreground">
                  <th className="px-phi-md py-phi-xs font-medium">{tab === "materials" ? "Material" : tab === "labour" ? "Work type" : "Expense"}</th>
                  <th className="px-phi-xs py-phi-xs font-medium">{tab === "other" ? "Category" : "Quantity × rate"}</th>
                  <th className="px-phi-xs py-phi-xs font-medium">Date</th>
                  <th className="px-phi-md py-phi-xs text-right font-medium">Amount</th>
                </tr>
              </thead>
              <tbody>
                {rows.slice(0, 100).map((e, i) => (
                  <tr key={e._id ?? i} className="border-b last:border-0">
                    <td className="px-phi-md py-phi-xs font-medium">{e.name || e.title || e.type || "—"}</td>
                    <td className="num px-phi-xs py-phi-xs text-muted-foreground">
                      {tab === "materials" && `${(e.qnt ?? 0).toLocaleString("en-IN")} ${e.unit ?? ""} × ${formatINR(e.perUnitCost)}`}
                      {tab === "labour" && (e.count ? `${e.count} × ${formatINR(e.perLaborCost)}` : "—")}
                      {tab === "other" && (e.type || "—")}
                    </td>
                    <td className="num px-phi-xs py-phi-xs text-muted-foreground">{formatDate(dateOf(e))}</td>
                    <td className="num px-phi-md py-phi-xs text-right font-medium">{formatINR(amountOf(tab, e))}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="border-t bg-muted/30">
                  <td colSpan={3} className="px-phi-md py-phi-xs text-phi-callout font-medium">
                    Total{rows.length > 100 ? ` (${rows.length} entries, latest 100 shown)` : ""}
                  </td>
                  <td className="num px-phi-md py-phi-xs text-right font-semibold">{formatINR(totals[tab])}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}
      </Panel>
    </div>
  );
}
