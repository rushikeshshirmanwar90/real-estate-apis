"use client";
/* eslint-disable @next/next/no-img-element -- project photos can live on any host the app used */

import Link from "next/link";
import { useRouter } from "next/navigation";
import { Building2, MoreHorizontal, Pencil, SquareArrowOutUpRight, Trash2 } from "lucide-react";
import { Button } from "@/components/portal/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Meter } from "@/components/portal/ui";
import { StatusBadge, StatusDot } from "@/components/portal/projects/project-status";
import {
  PROJECT_STATUSES,
  formatINR,
  locationOf,
  statusOf,
  type ProjectStatus,
  type ProjectSummary,
} from "@/lib/portal/projects";
import { cn } from "@/lib/utils";

export interface ProjectActions {
  onStatusChange: (project: ProjectSummary, status: ProjectStatus) => void;
  onDelete: (project: ProjectSummary) => void;
}

/** Project photo, or a neutral placeholder when there is none. */
export function ProjectCover({ src, name, className }: { src?: string; name: string; className?: string }) {
  return src ? (
    <img src={src} alt={name} className={cn("h-full w-full object-cover", className)} />
  ) : (
    <div className={cn("flex h-full w-full items-center justify-center bg-fill", className)}>
      <Building2 className="h-1/3 max-h-8 w-1/3 max-w-8 text-label-tertiary stroke-[1.5]" />
    </div>
  );
}

export function ProjectThumb({ src, name, className }: { src?: string; name: string; className?: string }) {
  return (
    <div className={cn("shrink-0 overflow-hidden rounded-md border border-separator bg-fill", className)}>
      <ProjectCover src={src} name={name} />
    </div>
  );
}

const spendTone = (ratio: number) => (ratio > 1 ? "red" : ratio > 0.85 ? "amber" : "brand") as "red" | "amber" | "brand";

export function ProjectActionsMenu({ project, onStatusChange, onDelete, className }: { project: ProjectSummary; className?: string } & ProjectActions) {
  const router = useRouter();
  const status = statusOf(project);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" className={cn("text-muted-foreground data-[state=open]:bg-accent", className)} aria-label={`Actions for ${project.name}`}>
          <MoreHorizontal className="h-4 w-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-48">
        <DropdownMenuItem onSelect={() => router.push(`/portal/projects/${project._id}`)}>
          <SquareArrowOutUpRight className="mr-phi-2xs h-4 w-4" /> Open
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => router.push(`/portal/projects/${project._id}/edit`)}>
          <Pencil className="mr-phi-2xs h-4 w-4" /> Edit details
        </DropdownMenuItem>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>
            <StatusDot status={status} className="ml-phi-3xs mr-phi-xs" /> Status
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-40">
            <DropdownMenuLabel className="text-phi-label font-normal text-muted-foreground">Set status</DropdownMenuLabel>
            {PROJECT_STATUSES.map((s) => (
              <DropdownMenuItem key={s.value} disabled={s.value === status} onSelect={() => onStatusChange(project, s.value)}>
                <StatusDot status={s.value} className="ml-phi-3xs mr-phi-xs" />
                {s.label}
              </DropdownMenuItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => onDelete(project)} className="text-danger focus:bg-danger-soft focus:text-danger">
          <Trash2 className="mr-phi-2xs h-4 w-4" /> Delete
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function ProjectGridCard({ project, ...actions }: { project: ProjectSummary } & ProjectActions) {
  const status = statusOf(project);
  const budget = project.budget || 0;
  const spent = project.spent || 0;
  const ratio = budget ? spent / budget : 0;
  return (
    <article className="group relative flex flex-col overflow-hidden rounded-phi-card border bg-card shadow-phi-sm transition-shadow hover:shadow-phi-md">
      <Link href={`/portal/projects/${project._id}`} className="absolute inset-0 z-0" aria-label={`Open ${project.name}`} />
      <div className="relative aspect-[1.618/1] overflow-hidden border-b bg-fill">
        <ProjectCover src={project.coverImage} name={project.name} />
        <div className="absolute left-3 top-3">
          <StatusBadge status={status} chip />
        </div>
      </div>

      <div className="flex flex-1 flex-col p-phi-md">
        <div className="flex items-start gap-phi-2xs">
          <div className="min-w-0 flex-1">
            <h3 className="truncate text-phi-body font-semibold group-hover:text-primary">{project.name}</h3>
            <p className="mt-phi-3xs truncate text-phi-callout text-muted-foreground">{locationOf(project) || project.address}</p>
          </div>
          <ProjectActionsMenu project={project} {...actions} className="relative z-10 -mr-phi-2xs -mt-phi-3xs" />
        </div>

        <dl className="mt-phi-md grid grid-cols-2 gap-phi-md border-t pt-phi-xs">
          <div>
            <dt className="text-phi-label text-muted-foreground">Progress</dt>
            <dd className="num mt-phi-3xs text-phi-body font-semibold">{Math.round(project.progress || 0)}%</dd>
            <Meter value={project.progress || 0} tone="green" className="mt-phi-2xs" />
          </div>
          <div>
            <dt className="text-phi-label text-muted-foreground">Spent</dt>
            <dd className="num mt-phi-3xs truncate text-phi-body">
              <span className={cn("font-semibold", ratio > 1 && "text-danger")}>{formatINR(spent, true)}</span>
              <span className="text-muted-foreground"> / {budget ? formatINR(budget, true) : "—"}</span>
            </dd>
            <Meter value={ratio * 100} tone={spendTone(ratio)} className="mt-phi-2xs" />
          </div>
        </dl>

        <p className="mt-phi-md truncate text-phi-label text-muted-foreground">
          {project.sections.length} section{project.sections.length === 1 ? "" : "s"} · {project.staffCount} staff
          {project.siteEngineer?.name ? ` · ${project.siteEngineer.name}` : ""}
        </p>
      </div>
    </article>
  );
}

export function ProjectsTable({ projects, ...actions }: { projects: ProjectSummary[] } & ProjectActions) {
  const router = useRouter();
  return (
    <div className="overflow-hidden rounded-phi-card border bg-card shadow-phi-sm">
      <div className="scroll-thin overflow-x-auto">
        <table className="w-full min-w-[760px] text-phi-body">
          <thead className="bg-muted/50">
            <tr className="border-b text-left text-phi-label text-muted-foreground">
              <th className="px-phi-md py-phi-xs font-medium">Project</th>
              <th className="px-phi-xs py-phi-xs font-medium">Status</th>
              <th className="px-phi-xs py-phi-xs font-medium">Progress</th>
              <th className="px-phi-xs py-phi-xs text-right font-medium">Budget</th>
              <th className="px-phi-xs py-phi-xs text-right font-medium">Spent</th>
              <th className="px-phi-xs py-phi-xs font-medium">Site engineer</th>
              <th className="px-phi-xs py-phi-xs text-right font-medium">Sections</th>
              <th className="w-12 px-phi-2xs py-phi-xs" />
            </tr>
          </thead>
          <tbody>
            {projects.map((p) => {
              const budget = p.budget || 0;
              const spent = p.spent || 0;
              const ratio = budget ? spent / budget : 0;
              return (
                <tr
                  key={p._id}
                  onClick={() => router.push(`/portal/projects/${p._id}`)}
                  className="group cursor-pointer border-b transition-colors last:border-0 hover:bg-muted/40"
                >
                  <td className="px-phi-md py-phi-xs">
                    <div className="flex items-center gap-phi-xs">
                      <ProjectThumb src={p.coverImage} name={p.name} className="h-9 w-[3.64rem]" />
                      <div className="min-w-0">
                        <Link
                          href={`/portal/projects/${p._id}`}
                          onClick={(e) => e.stopPropagation()}
                          className="block max-w-[260px] truncate font-medium group-hover:text-primary"
                        >
                          {p.name}
                        </Link>
                        <p className="max-w-[260px] truncate text-phi-label text-muted-foreground">{locationOf(p) || p.address}</p>
                      </div>
                    </div>
                  </td>
                  <td className="px-phi-xs py-phi-xs">
                    <StatusBadge status={statusOf(p)} />
                  </td>
                  <td className="w-36 px-phi-xs py-phi-xs">
                    <div className="flex items-center gap-phi-xs">
                      <Meter value={p.progress || 0} tone="green" className="flex-1" />
                      <span className="num w-8 text-right text-phi-label text-muted-foreground">{Math.round(p.progress || 0)}%</span>
                    </div>
                  </td>
                  <td className="num whitespace-nowrap px-phi-xs py-phi-xs text-right text-muted-foreground">{budget ? formatINR(budget, true) : "—"}</td>
                  <td className={cn("num px-phi-xs py-phi-xs text-right font-medium", ratio > 1 && "text-danger")}>
                    {formatINR(spent, true)}
                    {budget > 0 && <span className="block text-phi-label font-normal text-muted-foreground">{Math.round(ratio * 100)}% used</span>}
                  </td>
                  <td className="max-w-[160px] truncate px-phi-xs py-phi-xs text-muted-foreground">{p.siteEngineer?.name || "—"}</td>
                  <td className="num whitespace-nowrap px-phi-xs py-phi-xs text-right text-muted-foreground">{p.sections.length}</td>
                  <td className="px-phi-2xs py-phi-xs" onClick={(e) => e.stopPropagation()}>
                    <ProjectActionsMenu project={p} {...actions} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
