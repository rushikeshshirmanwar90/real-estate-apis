"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { AlertTriangle, FolderKanban, LayoutGrid, Plus, RefreshCw, Rows3, Search, X } from "lucide-react";
import { Button } from "@/components/portal/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useActingUser } from "@/components/portal/portal-provider";
import { successToast, errorToast } from "@/components/toasts";
import { DeleteProjectDialog } from "@/components/portal/projects/delete-project-dialog";
import { ProjectGridCard, ProjectsTable } from "@/components/portal/projects/project-card";
import { EmptyState, Metric, MetricStrip, PageHeader, Panel } from "@/components/portal/ui";
import { errorMessage } from "@/lib/portal/api";
import {
  PROJECT_STATUSES,
  fetchProjects,
  formatINR,
  locationOf,
  setProjectStatus,
  statusOf,
  type ProjectStatus,
  type ProjectSummary,
} from "@/lib/portal/projects";
import { cn } from "@/lib/utils";

type Filter = "all" | ProjectStatus;
type Sort = "updated" | "newest" | "name" | "budget" | "progress";
type View = "table" | "grid";

const SORTS: { value: Sort; label: string }[] = [
  { value: "updated", label: "Last updated" },
  { value: "newest", label: "Date created" },
  { value: "name", label: "Name" },
  { value: "budget", label: "Budget" },
  { value: "progress", label: "Progress" },
];

const VIEW_KEY = "xsite_portal_projects_view_v2";
const time = (d?: string) => new Date(d ?? 0).getTime();

const sorters: Record<Sort, (a: ProjectSummary, b: ProjectSummary) => number> = {
  updated: (a, b) => time(b.updatedAt) - time(a.updatedAt),
  newest: (a, b) => time(b.createdAt) - time(a.createdAt),
  name: (a, b) => a.name.localeCompare(b.name),
  budget: (a, b) => (b.budget || 0) - (a.budget || 0),
  progress: (a, b) => (b.progress || 0) - (a.progress || 0),
};

export default function ProjectsPage() {
  const user = useActingUser();
  const [projects, setProjects] = useState<ProjectSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [sort, setSort] = useState<Sort>("updated");
  const [view, setView] = useState<View>("table");
  const [toDelete, setToDelete] = useState<ProjectSummary | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setProjects(await fetchProjects());
    } catch (e) {
      setError(errorMessage(e));
    }
  }, []);

  useEffect(() => {
    load();
    try {
      const saved = localStorage.getItem(VIEW_KEY);
      if (saved === "grid" || saved === "table") setView(saved);
    } catch {
      /* ignore */
    }
  }, [load]);

  const changeView = (v: View) => {
    setView(v);
    try {
      localStorage.setItem(VIEW_KEY, v);
    } catch {
      /* ignore */
    }
  };

  const changeStatus = async (project: ProjectSummary, status: ProjectStatus) => {
    // Update the row right away; roll back if the server refuses
    const previous = projects;
    setProjects((list) =>
      list?.map((p) => (p._id === project._id ? { ...p, projectType: status, isCompleted: status === "completed" } : p)) ?? list
    );
    try {
      await setProjectStatus(project._id, status, user);
      successToast(`${project.name} is now ${status}`);
    } catch (e) {
      setProjects(previous);
      errorToast(errorMessage(e));
    }
  };

  const counts = useMemo(() => {
    const c: Record<Filter, number> = { all: 0, ongoing: 0, upcoming: 0, completed: 0 };
    for (const p of projects ?? []) {
      c.all++;
      c[statusOf(p)]++;
    }
    return c;
  }, [projects]);

  const totals = useMemo(
    () => (projects ?? []).reduce((t, p) => ({ budget: t.budget + (p.budget || 0), spent: t.spent + (p.spent || 0) }), { budget: 0, spent: 0 }),
    [projects]
  );

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (projects ?? [])
      .filter((p) => filter === "all" || statusOf(p) === filter)
      .filter(
        (p) =>
          !q ||
          p.name.toLowerCase().includes(q) ||
          locationOf(p).toLowerCase().includes(q) ||
          (p.address || "").toLowerCase().includes(q) ||
          (p.siteEngineer?.name || "").toLowerCase().includes(q)
      )
      .sort(sorters[sort]);
  }, [projects, query, filter, sort]);

  const actions = { onStatusChange: changeStatus, onDelete: setToDelete };
  const newButton = (
    <Button asChild>
      <Link href="/portal/projects/new">
        <Plus className="mr-phi-2xs h-4 w-4" /> New project
      </Link>
    </Button>
  );

  return (
    <>
      <PageHeader title="Projects" description="Every site your company is building, with progress and spending." actions={newButton} />

      {error ? (
        <Panel>
          <EmptyState
            icon={AlertTriangle}
            title="Couldn't load your projects"
            description={error}
            action={
              <Button variant="outline" onClick={load}>
                <RefreshCw className="mr-phi-2xs h-3.5 w-3.5" /> Try again
              </Button>
            }
          />
        </Panel>
      ) : !projects ? (
        <div className="space-y-phi-lg">
          <Skeleton className="h-[92px] rounded-phi-card" />
          <Skeleton className="h-10 rounded-phi-card" />
          <Skeleton className="h-[360px] rounded-phi-card" />
        </div>
      ) : projects.length === 0 ? (
        <Panel>
          <EmptyState
            icon={FolderKanban}
            title="Create your first project"
            description="Add a project for each site to track its buildings, team, progress and spending in one place. Your team sees it in the Xsite app."
            action={newButton}
          />
        </Panel>
      ) : (
        <div className="space-y-phi-lg">
          <MetricStrip>
            <Metric label="Ongoing" value={counts.ongoing} sub={`of ${counts.all} projects`} />
            <Metric label="Upcoming" value={counts.upcoming} sub="Not started yet" />
            <Metric label="Completed" value={counts.completed} sub="Handed over" />
            <Metric
              label="Spent"
              value={formatINR(totals.spent, true)}
              sub={totals.budget ? `of ${formatINR(totals.budget, true)} budgeted` : "No budgets set"}
            />
          </MetricStrip>

          <div className="space-y-phi-xs">
            <div className="flex flex-col gap-phi-2xs lg:flex-row lg:items-center">
              <div className="flex gap-phi-3xs overflow-x-auto rounded-md border bg-muted/60 p-phi-3xs">
                {(["all", ...PROJECT_STATUSES.map((s) => s.value)] as Filter[]).map((f) => (
                  <button
                    key={f}
                    onClick={() => setFilter(f)}
                    aria-pressed={filter === f}
                    className={cn(
                      "flex h-7 items-center gap-phi-2xs whitespace-nowrap rounded px-phi-xs text-phi-callout font-medium capitalize transition-colors",
                      filter === f ? "bg-surface text-foreground shadow-phi-sm" : "text-muted-foreground hover:text-foreground"
                    )}
                  >
                    {f}
                    <span className="num text-phi-label text-muted-foreground">{counts[f]}</span>
                  </button>
                ))}
              </div>
              <div className="flex flex-1 gap-phi-2xs">
                <div className="relative flex-1 lg:max-w-xs">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Search projects"
                    className="p-field-sm pl-8 pr-8"
                  />
                  {query && (
                    <button
                      onClick={() => setQuery("")}
                      className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-phi-3xs text-muted-foreground hover:text-foreground"
                      aria-label="Clear search"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
                <div className="ml-auto flex gap-phi-2xs">
                  <Select value={sort} onValueChange={(v) => setSort(v as Sort)}>
                    <SelectTrigger className="p-field-sm w-[10.5rem]" aria-label="Sort by">
                      <span className="mr-phi-3xs text-muted-foreground">Sort:</span>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent align="end">
                      {SORTS.map((s) => (
                        <SelectItem key={s.value} value={s.value} className="text-phi-callout">
                          {s.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <div className="hidden rounded-md border p-phi-3xs sm:flex">
                    {(
                      [
                        { v: "table", icon: Rows3, label: "Table view" },
                        { v: "grid", icon: LayoutGrid, label: "Card view" },
                      ] as const
                    ).map(({ v, icon: Icon, label }) => (
                      <button
                        key={v}
                        onClick={() => changeView(v)}
                        aria-label={label}
                        title={label}
                        aria-pressed={view === v}
                        className={cn(
                          "flex h-7 w-7 items-center justify-center rounded transition-colors",
                          view === v ? "bg-muted text-foreground" : "text-muted-foreground hover:text-foreground"
                        )}
                      >
                        <Icon className="h-4 w-4" />
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </div>

            {visible.length === 0 ? (
              <Panel>
                <EmptyState
                  icon={Search}
                  title="No matching projects"
                  description="Try a different search term or status."
                  action={
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        setQuery("");
                        setFilter("all");
                      }}
                    >
                      Clear filters
                    </Button>
                  }
                />
              </Panel>
            ) : (
              <>
                {view === "table" && (
                  <div className="hidden sm:block">
                    <ProjectsTable projects={visible} {...actions} />
                  </div>
                )}
                {/* Phones always get cards; the table needs more width */}
                <div className={cn("grid gap-phi-md sm:grid-cols-2 xl:grid-cols-3", view === "table" && "sm:hidden")}>
                  {visible.map((p) => (
                    <ProjectGridCard key={p._id} project={p} {...actions} />
                  ))}
                </div>
              </>
            )}
            {visible.length > 0 && (
              <p className="num text-phi-label text-muted-foreground">
                Showing {visible.length} of {projects.length} project{projects.length === 1 ? "" : "s"}
              </p>
            )}
          </div>
        </div>
      )}

      <DeleteProjectDialog
        project={toDelete}
        open={!!toDelete}
        onOpenChange={(open) => !open && setToDelete(null)}
        onDeleted={() => setProjects((list) => list?.filter((p) => p._id !== toDelete?._id) ?? list)}
      />
    </>
  );
}
