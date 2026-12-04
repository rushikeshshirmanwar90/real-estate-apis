"use client";
/* eslint-disable @next/next/no-img-element -- project photos can live on any host the app used */

import { useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { ChevronDown, ChevronLeft, ChevronRight, ExternalLink, Images, MoreHorizontal, Pencil, Phone, Trash2, X } from "lucide-react";
import { Button } from "@/components/portal/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useActingUser, useBreadcrumb } from "@/components/portal/portal-provider";
import { successToast, errorToast } from "@/components/toasts";
import { AmenityIcon } from "@/components/portal/projects/amenities";
import { CostsPanel } from "@/components/portal/projects/costs-panel";
import { DeleteProjectDialog } from "@/components/portal/projects/delete-project-dialog";
import { ProjectLoadState } from "@/components/portal/projects/project-state";
import { STATUS_STYLES, StatusBadge, StatusDot } from "@/components/portal/projects/project-status";
import { SectionsPanel } from "@/components/portal/projects/sections-panel";
import { TeamPanel } from "@/components/portal/projects/team-panel";
import { useProject } from "@/components/portal/projects/use-project";
import { DetailList, EmptyState, Meter, Metric, MetricStrip, PageHeader, Panel } from "@/components/portal/ui";
import { errorMessage } from "@/lib/portal/api";
import {
  PROJECT_STATUSES,
  formatDate,
  formatINR,
  locationOf,
  setProjectStatus,
  statusOf,
  type Project,
  type ProjectStatus,
} from "@/lib/portal/projects";
import { cn } from "@/lib/utils";

function Gallery({ images, name }: { images: string[]; name: string }) {
  const [index, setIndex] = useState<number | null>(null);
  if (images.length === 0) {
    return (
      <Panel bodyClassName="p-0">
        <EmptyState icon={Images} title="No photos yet" description="Add site photos from Edit project. The first one becomes the cover." className="py-phi-xl" />
      </Panel>
    );
  }
  const step = (d: number) => setIndex((i) => (i === null ? i : (i + d + images.length) % images.length));
  const tiles = images.slice(0, 3);
  return (
    <>
      <div
        className={cn(
          "grid gap-phi-2xs overflow-hidden rounded-phi-card",
          tiles.length > 1 && "sm:grid-cols-[minmax(0,1.618fr)_minmax(0,1fr)] sm:grid-rows-2"
        )}
      >
        {tiles.map((src, i) => (
          <button
            key={src}
            onClick={() => setIndex(i)}
            aria-label={`View photo ${i + 1} of ${images.length}`}
            className={cn(
              "group relative overflow-hidden bg-fill",
              i === 0 ? "aspect-[1.618/1] sm:row-span-2" : "hidden sm:block",
              tiles.length === 2 && i === 1 && "sm:row-span-2"
            )}
          >
            <img src={src} alt={`${name}, photo ${i + 1}`} className="absolute inset-0 h-full w-full object-cover transition-opacity group-hover:opacity-90" />
            {i === tiles.length - 1 && images.length > 1 && (
              <span className="absolute bottom-phi-xs right-phi-xs rounded-[0.618em] bg-surface/95 px-[0.618em] py-[0.3em] text-phi-label font-medium shadow-phi-md backdrop-blur">
                View all {images.length}
              </span>
            )}
          </button>
        ))}
      </div>

      <Dialog open={index !== null} onOpenChange={(open) => !open && setIndex(null)}>
        <DialogContent
          className="rounded-phi-card sm:rounded-phi-card max-w-5xl gap-0 border-0 bg-neutral-950 p-0 sm:rounded-lg [&>button]:hidden"
          onKeyDown={(e) => {
            if (e.key === "ArrowRight") step(1);
            if (e.key === "ArrowLeft") step(-1);
          }}
        >
          <DialogTitle className="sr-only">{name} photos</DialogTitle>
          {index !== null && (
            <div className="relative">
              <div className="flex items-center justify-between px-phi-md py-phi-xs text-phi-callout text-white/80">
                <span className="num">
                  {index + 1} of {images.length}
                </span>
                <button onClick={() => setIndex(null)} className="rounded p-phi-3xs hover:bg-white/10" aria-label="Close">
                  <X className="h-4 w-4" />
                </button>
              </div>
              <img src={images[index]} alt={`${name}, photo ${index + 1}`} className="max-h-[78vh] w-full object-contain" />
              {images.length > 1 && (
                <>
                  <button onClick={() => step(-1)} className="absolute left-3 top-1/2 rounded-full bg-black/50 p-phi-2xs text-white hover:bg-black/70" aria-label="Previous photo">
                    <ChevronLeft className="h-5 w-5" />
                  </button>
                  <button onClick={() => step(1)} className="absolute right-3 top-1/2 rounded-full bg-black/50 p-phi-2xs text-white hover:bg-black/70" aria-label="Next photo">
                    <ChevronRight className="h-5 w-5" />
                  </button>
                </>
              )}
              <div className="scroll-thin flex gap-phi-2xs overflow-x-auto p-phi-xs">
                {images.map((src, i) => (
                  <button
                    key={src}
                    onClick={() => setIndex(i)}
                    className={cn("h-10 w-[4.045rem] shrink-0 overflow-hidden rounded opacity-50 transition-opacity hover:opacity-100", i === index && "opacity-100 ring-2 ring-white")}
                  >
                    <img src={src} alt="" className="h-full w-full object-cover" />
                  </button>
                ))}
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

function Overview({ project }: { project: Project }) {
  const hasCoords = typeof project.latitude === "number" && typeof project.longitude === "number";
  const mapsUrl = hasCoords
    ? `https://www.google.com/maps?q=${project.latitude},${project.longitude}`
    : `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent([project.address, locationOf(project)].filter(Boolean).join(", "))}`;
  const budget = project.budget || 0;
  const spent = project.spent || 0;
  const ratio = budget ? spent / budget : 0;
  const status = statusOf(project);

  return (
    <div className="grid gap-phi-lg lg:grid-cols-[minmax(0,2.618fr)_minmax(17rem,1fr)]">
      <div className="min-w-0 space-y-phi-lg">
        <Gallery images={project.images ?? []} name={project.name} />

        <Panel title="About">
          {project.description ? (
            <p className="whitespace-pre-line text-phi-body text-label-secondary">{project.description}</p>
          ) : (
            <p className="text-phi-body text-muted-foreground">No description yet.</p>
          )}
        </Panel>

        <Panel title="Amenities" description={project.amenities?.length ? `${project.amenities.length} listed` : undefined}>
          {project.amenities?.length ? (
            <ul className="grid gap-x-phi-lg gap-y-phi-xs sm:grid-cols-2 xl:grid-cols-3">
              {project.amenities.map((a) => (
                <li key={a.name} className="flex items-center gap-phi-xs text-phi-body">
                  <AmenityIcon icon={a.icon} className="h-4 w-4 text-muted-foreground" />
                  <span className="truncate">{a.name}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-phi-body text-muted-foreground">No amenities listed.</p>
          )}
        </Panel>
      </div>

      <aside className="space-y-phi-lg">
        <Panel title="Details">
          <DetailList
            items={[
              { label: "Status", value: <StatusBadge status={status} className="justify-end" /> },
              {
                label: "Progress",
                value: (
                  <span className="flex items-center justify-end gap-phi-xs">
                    <Meter value={project.progress || 0} tone="green" className="w-20" />
                    <span className="num w-9 text-right">{Math.round(project.progress || 0)}%</span>
                  </span>
                ),
              },
              { label: "Budget", value: <span className="num">{budget ? formatINR(budget) : "—"}</span> },
              {
                label: "Spent",
                value: <span className={cn("num", ratio > 1 && "text-danger")}>{formatINR(spent)}</span>,
              },
              ...(budget ? [{ label: ratio > 1 ? "Over budget" : "Remaining", value: <span className={cn("num", ratio > 1 && "text-danger")}>{formatINR(Math.abs(budget - spent))}</span> }] : []),
              { label: "Created", value: formatDate(project.createdAt) },
              { label: "Last updated", value: formatDate(project.updatedAt) },
            ]}
          />
        </Panel>

        <Panel
          title="Location"
          actions={
            <Button asChild variant="ghost">
              <a href={mapsUrl} target="_blank" rel="noreferrer">
                Maps <ExternalLink className="ml-phi-3xs h-3 w-3" />
              </a>
            </Button>
          }
        >
          <p className="text-phi-body">{project.address}</p>
          {locationOf(project) && <p className="mt-phi-3xs text-phi-body text-muted-foreground">{locationOf(project)}</p>}
          {hasCoords && (
            <p className="num mt-phi-xs font-mono text-phi-label text-muted-foreground">
              {project.latitude?.toFixed(5)}, {project.longitude?.toFixed(5)}
            </p>
          )}
        </Panel>

        <Panel title="Site engineer">
          {project.siteEngineer?.name || project.siteEngineer?.phoneNumber ? (
            <div className="flex items-center justify-between gap-phi-xs">
              <div className="min-w-0">
                <p className="truncate text-phi-body font-medium">{project.siteEngineer?.name || "Unnamed"}</p>
                {project.siteEngineer?.phoneNumber && <p className="num text-phi-callout text-muted-foreground">{project.siteEngineer.phoneNumber}</p>}
              </div>
              {project.siteEngineer?.phoneNumber && (
                <Button asChild variant="outline">
                  <a href={`tel:${project.siteEngineer.phoneNumber}`}>
                    <Phone className="mr-phi-2xs h-3.5 w-3.5" /> Call
                  </a>
                </Button>
              )}
            </div>
          ) : (
            <p className="text-phi-body text-muted-foreground">No one assigned yet.</p>
          )}
        </Panel>
      </aside>
    </div>
  );
}

export default function ProjectDetailPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const user = useActingUser();
  const { project, setProject, error, reload } = useProject(id);
  const [deleting, setDeleting] = useState(false);
  const [statusBusy, setStatusBusy] = useState(false);
  useBreadcrumb(project?.name);

  if (!project) return <ProjectLoadState error={error} onRetry={reload} />;

  const status = statusOf(project);
  const location = locationOf(project);
  const budget = project.budget || 0;
  const spent = project.spent || 0;

  const changeStatus = async (next: ProjectStatus) => {
    setStatusBusy(true);
    try {
      setProject(await setProjectStatus(project._id, next, user));
      successToast(`Marked as ${next}`);
    } catch (e) {
      errorToast(errorMessage(e));
    } finally {
      setStatusBusy(false);
    }
  };

  const tabs = [
    { value: "overview", label: "Overview" },
    { value: "sections", label: "Sections", count: project.section?.length ?? 0 },
    { value: "team", label: "Team", count: project.assignedStaff?.length ?? 0 },
    { value: "costs", label: "Costs" },
  ];

  return (
    <>
      <PageHeader
        back={{ href: "/portal/projects", label: "Projects" }}
        title={project.name}
        actions={
          <>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" disabled={statusBusy}>
                  <StatusDot status={status} className="mr-phi-xs" />
                  {STATUS_STYLES[status].label}
                  <ChevronDown className="ml-phi-2xs h-3.5 w-3.5 text-muted-foreground" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-44">
                <DropdownMenuLabel className="text-phi-label font-normal text-muted-foreground">Set status</DropdownMenuLabel>
                {PROJECT_STATUSES.map((s) => (
                  <DropdownMenuItem key={s.value} disabled={s.value === status} onSelect={() => changeStatus(s.value)}>
                    <StatusDot status={s.value} className="ml-phi-3xs mr-phi-xs" />
                    {s.label}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
            <Button asChild variant="outline">
              <Link href={`/portal/projects/${project._id}/edit`}>
                <Pencil className="mr-phi-2xs h-3.5 w-3.5" /> Edit
              </Link>
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" size="icon" aria-label="More actions">
                  <MoreHorizontal className="h-4 w-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={() => setDeleting(true)} className="text-danger focus:bg-danger-soft focus:text-danger">
                  <Trash2 className="mr-phi-2xs h-4 w-4" /> Delete project
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        }
      >
        <p className="mt-phi-2xs text-phi-body text-muted-foreground">
          {location || project.address}
          <span className="mx-phi-2xs text-label-tertiary">·</span>
          Created {formatDate(project.createdAt)}
        </p>
      </PageHeader>

      <MetricStrip className="mb-phi-lg">
        <Metric label="Progress" value={`${Math.round(project.progress || 0)}%`} sub={STATUS_STYLES[status].label} />
        <Metric label="Budget" value={budget ? formatINR(budget, true) : "—"} sub={budget ? formatINR(budget) : "Not set"} />
        <Metric
          label="Spent"
          value={<span className={cn(budget && spent > budget && "text-danger")}>{formatINR(spent, true)}</span>}
          sub={budget ? `${Math.round((spent / budget) * 100)}% of budget` : "Tracked from the app"}
        />
        <Metric
          label="Team"
          value={project.assignedStaff?.length ?? 0}
          sub={`${project.section?.length ?? 0} section${project.section?.length === 1 ? "" : "s"} of work`}
        />
      </MetricStrip>

      <Tabs defaultValue="overview">
        <TabsList className="mb-phi-lg h-auto w-full justify-start gap-phi-md overflow-x-auto rounded-none border-b bg-transparent p-0">
          {tabs.map((t) => (
            <TabsTrigger
              key={t.value}
              value={t.value}
              className="-mb-px gap-phi-2xs rounded-none border-b-2 border-transparent px-phi-3xs pb-phi-xs pt-phi-3xs text-phi-callout font-medium text-muted-foreground shadow-none transition-colors hover:text-foreground data-[state=active]:border-primary data-[state=active]:bg-transparent data-[state=active]:text-foreground data-[state=active]:shadow-none"
            >
              {t.label}
              {t.count !== undefined && (
                <span className="num rounded bg-muted px-phi-2xs py-px text-phi-caption font-medium text-muted-foreground">{t.count}</span>
              )}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value="overview" className="mt-0">
          <Overview project={project} />
        </TabsContent>
        <TabsContent value="sections" className="mt-0">
          <SectionsPanel project={project} onChanged={reload} />
        </TabsContent>
        <TabsContent value="team" className="mt-0">
          <TeamPanel project={project} onSaved={setProject} />
        </TabsContent>
        <TabsContent value="costs" className="mt-0">
          <CostsPanel project={project} />
        </TabsContent>
      </Tabs>

      <DeleteProjectDialog
        project={deleting ? project : null}
        open={deleting}
        onOpenChange={setDeleting}
        onDeleted={() => router.replace("/portal/projects")}
      />
    </>
  );
}
