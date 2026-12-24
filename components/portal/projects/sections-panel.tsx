"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Building, CheckCircle2, Home, Layers, Loader2, MoreHorizontal, Pencil, Plus, RotateCcw, Square, Trash2 } from "lucide-react";
import { Button } from "@/components/portal/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { successToast, errorToast } from "@/components/toasts";
import { EmptyState, Panel } from "@/components/portal/ui";
import { errorMessage } from "@/lib/portal/api";
import {
  SECTION_LABELS,
  canCompleteSection,
  createSection,
  deleteSection,
  fetchSectionDetail,
  sectionKind,
  setSectionCompleted,
  updateSection,
  type Project,
  type ProjectSection,
  type SectionKind,
} from "@/lib/portal/projects";
import { cn } from "@/lib/utils";

const KIND_META: Record<SectionKind, { icon: React.ElementType; blurb: string; columns: string[] }> = {
  building: { icon: Building, blurb: "Apartments or offices across floors, with units to sell.", columns: ["Floors", "Units", "Booked"] },
  "row house": { icon: Home, blurb: "A group of independent houses or villas.", columns: ["Houses", "Booked", "Area"] },
  other: { icon: Square, blurb: "Clubhouse, roads, landscaping or any other work area.", columns: ["Area"] },
};
const KINDS: SectionKind[] = ["building", "row house", "other"];
const sqft = (n: unknown) => (n ? `${Number(n).toLocaleString("en-IN")} sq ft` : "—");

// ---------------------------------------------------------------------------
// Add / edit dialog
// ---------------------------------------------------------------------------

interface SectionDraft {
  name: string;
  description: string;
  slabsCount: string;
  hasTerrace: boolean;
  hasBasement: boolean;
  hasGroundFloor: boolean;
  totalHouse: string;
  area: string;
}

const emptyDraft: SectionDraft = {
  name: "",
  description: "",
  slabsCount: "1",
  hasTerrace: true,
  hasBasement: false,
  hasGroundFloor: true,
  totalHouse: "",
  area: "",
};

function Check({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <label className="flex cursor-pointer items-center gap-phi-2xs text-phi-callout">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="h-4 w-4 rounded accent-primary" />
      {label}
    </label>
  );
}

function SectionDialog({
  project,
  editing,
  open,
  onOpenChange,
  onSaved,
}: {
  project: Project;
  editing: { section: ProjectSection; detail: any } | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: () => void;
}) {
  const [kind, setKind] = useState<SectionKind>("building");
  const [draft, setDraft] = useState<SectionDraft>(emptyDraft);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    if (editing) {
      const d = editing.detail ?? {};
      setKind(sectionKind(editing.section.type));
      setDraft({
        ...emptyDraft,
        name: d.name ?? editing.section.name,
        description: d.description ?? "",
        hasBasement: !!d.hasBasement,
        hasGroundFloor: d.hasGroundFloor !== false,
        totalHouse: d.totalHouse != null ? String(d.totalHouse) : "",
        area: d.area != null ? String(d.area) : "",
      });
    } else {
      setKind("building");
      setDraft(emptyDraft);
    }
  }, [open, editing]);

  const set = <K extends keyof SectionDraft>(key: K, value: SectionDraft[K]) => setDraft((d) => ({ ...d, [key]: value }));
  const toNum = (v: string) => (v.trim() === "" ? undefined : Number(v));

  const validate = (): string | null => {
    if (!draft.name.trim()) return "Give the section a name.";
    if (!editing && kind === "building") {
      const slabs = Number(draft.slabsCount);
      if (!Number.isInteger(slabs) || slabs < 1 || slabs > 200) return "Number of slabs must be between 1 and 200.";
    }
    if (kind === "row house" && draft.totalHouse && (!Number.isInteger(Number(draft.totalHouse)) || Number(draft.totalHouse) < 0))
      return "Number of houses must be a whole number.";
    if (draft.area && (Number.isNaN(Number(draft.area)) || Number(draft.area) < 0)) return "Area must be a positive number.";
    return null;
  };

  const save = async () => {
    const problem = validate();
    if (problem) return setError(problem);
    setSaving(true);
    setError(null);
    const name = draft.name.trim();
    const description = draft.description.trim();
    const common =
      kind === "row house"
        ? { name, description, totalHouse: toNum(draft.totalHouse) ?? 0, area: toNum(draft.area) }
        : { name, description, area: toNum(draft.area) };
    try {
      if (editing) {
        const changes =
          kind === "building" ? { name, description, hasBasement: draft.hasBasement, hasGroundFloor: draft.hasGroundFloor } : common;
        await updateSection(kind, project._id, editing.section.sectionId, changes);
        successToast(`${name} updated`);
      } else {
        const input =
          kind === "building"
            ? {
                name,
                description,
                slabsCount: Number(draft.slabsCount),
                hasTerrace: draft.hasTerrace,
                hasBasement: draft.hasBasement,
                hasGroundFloor: draft.hasGroundFloor,
              }
            : common;
        await createSection(kind, project, input);
        successToast(`${name} added`);
      }
      onOpenChange(false);
      onSaved();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  };

  const fieldLabel = "text-phi-callout font-medium";

  return (
    <Dialog open={open} onOpenChange={(v) => !saving && onOpenChange(v)}>
      <DialogContent className="rounded-phi-card sm:rounded-phi-card max-h-[90vh] gap-0 overflow-y-auto p-0 sm:max-w-[520px]">
        <DialogHeader className="space-y-phi-3xs border-b px-phi-lg py-phi-md text-left">
          <DialogTitle className="text-phi-heading">{editing ? `Edit ${editing.section.name}` : "Add section"}</DialogTitle>
          <DialogDescription className="text-phi-callout">
            {editing ? `Update this ${SECTION_LABELS[kind].one.toLowerCase()}'s details.` : "Your team records materials, labour and progress against each section."}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-phi-md px-phi-lg py-phi-md">
          {!editing && (
            <div className="space-y-phi-2xs">
              <Label className={fieldLabel}>Type</Label>
              <div className="grid grid-cols-3 gap-phi-2xs" role="radiogroup">
                {KINDS.map((k) => {
                  const Icon = KIND_META[k].icon;
                  const on = kind === k;
                  return (
                    <button
                      key={k}
                      type="button"
                      role="radio"
                      aria-checked={on}
                      onClick={() => setKind(k)}
                      className={cn(
                        "flex items-center gap-phi-2xs rounded-md border px-phi-xs py-phi-xs text-left text-phi-callout font-medium transition-colors",
                        on ? "border-ring bg-brand-50 text-brand-ink" : "hover:bg-muted"
                      )}
                    >
                      <Icon className={cn("h-4 w-4", on ? "text-primary" : "text-muted-foreground")}/>
                      {SECTION_LABELS[k].one}
                    </button>
                  );
                })}
              </div>
              <p className="text-phi-label text-muted-foreground">{KIND_META[kind].blurb}</p>
            </div>
          )}

          <div className="space-y-phi-2xs">
            <Label htmlFor="section-name" className={fieldLabel}>Name</Label>
            <Input
              id="section-name"
              className="h-9"
              value={draft.name}
              onChange={(e) => set("name", e.target.value)}
              placeholder={kind === "building" ? "Tower A" : kind === "row house" ? "Phase 1 villas" : "Clubhouse"}
              maxLength={120}
              autoFocus
            />
          </div>

          {kind === "building" && !editing && (
            <div className="space-y-phi-2xs">
              <Label htmlFor="slabs" className={fieldLabel}>Slabs above ground</Label>
              <Input id="slabs" className="num h-9 w-32" inputMode="numeric" value={draft.slabsCount} onChange={(e) => set("slabsCount", e.target.value)} />
              <p className="text-phi-label text-muted-foreground">
                Creates the work stages Foundation, Slab 1{Number(draft.slabsCount) > 1 ? `–${Number(draft.slabsCount)}` : ""}
                {draft.hasTerrace ? " and Terrace" : ""}.
              </p>
            </div>
          )}

          {kind === "building" && (
            <div className="flex flex-wrap gap-x-phi-lg gap-y-phi-2xs">
              {!editing && <Check label="Terrace" checked={draft.hasTerrace} onChange={(v) => set("hasTerrace", v)} />}
              <Check label="Basement" checked={draft.hasBasement} onChange={(v) => set("hasBasement", v)} />
              <Check label="Ground floor" checked={draft.hasGroundFloor} onChange={(v) => set("hasGroundFloor", v)} />
            </div>
          )}

          {kind !== "building" && (
            <div className="grid gap-phi-md sm:grid-cols-2">
              {kind === "row house" && (
                <div className="space-y-phi-2xs">
                  <Label htmlFor="houses" className={fieldLabel}>Number of houses</Label>
                  <Input id="houses" className="num h-9" inputMode="numeric" value={draft.totalHouse} onChange={(e) => set("totalHouse", e.target.value)} placeholder="12" />
                </div>
              )}
              <div className="space-y-phi-2xs">
                <Label htmlFor="area" className={fieldLabel}>
                  Area <span className="font-normal text-muted-foreground">(sq ft, optional)</span>
                </Label>
                <Input id="area" className="num h-9" inputMode="decimal" value={draft.area} onChange={(e) => set("area", e.target.value)} />
              </div>
            </div>
          )}

          <div className="space-y-phi-2xs">
            <Label htmlFor="section-description" className={fieldLabel}>
              Description <span className="font-normal text-muted-foreground">(optional)</span>
            </Label>
            <Textarea id="section-description" rows={3} className="resize-none" value={draft.description} onChange={(e) => set("description", e.target.value)} />
          </div>

          {error && <p className="text-phi-callout text-danger">{error}</p>}
        </div>

        <DialogFooter className="gap-phi-2xs border-t bg-muted/40 px-phi-lg py-phi-xs sm:gap-0">
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>
            Cancel
          </Button>
          <Button onClick={save} disabled={saving}>
            {saving && <Loader2 className="mr-phi-2xs h-3.5 w-3.5 animate-spin" />}
            {editing ? "Save changes" : `Add ${SECTION_LABELS[kind].one.toLowerCase()}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

function statsFor(kind: SectionKind, d: any): string[] {
  if (!d) return KIND_META[kind].columns.map(() => "—");
  if (kind === "building") {
    const floors: any[] = Array.isArray(d.floors) ? d.floors : [];
    const units = floors.reduce((n, f) => n + (Array.isArray(f.units) ? f.units.length : f.totalUnits || 0), 0);
    const booked = floors.reduce(
      (n, f) => n + (Array.isArray(f.units) ? f.units.filter((u: any) => u.status === "Booked" || u.sold).length : f.totalBookedUnits || 0),
      0
    );
    return [String(floors.length || d.totalFloors || 0), String(units), String(booked || d.totalBookedUnits || 0)];
  }
  if (kind === "row house") return [String(d.totalHouse ?? 0), String(d.bookedHouse ?? 0), sqft(d.area)];
  return [sqft(d.area)];
}

function SectionRow({
  project,
  section,
  revision,
  onEdit,
  onChanged,
}: {
  project: Project;
  section: ProjectSection;
  /** Bumped after any change so the row reloads its details */
  revision: number;
  onEdit: (detail: any) => void;
  onChanged: () => void;
}) {
  const kind = sectionKind(section.type);
  const [detail, setDetail] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    fetchSectionDetail(kind, section.sectionId)
      .then((d) => alive && setDetail(d))
      .catch(() => alive && setDetail(null))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [kind, section.sectionId, revision]);

  const toggleComplete = async () => {
    setBusy(true);
    try {
      await setSectionCompleted(kind, section.sectionId, !section.isCompleted, project.clientId);
      successToast(section.isCompleted ? `${section.name} reopened` : `${section.name} marked complete`);
      onChanged();
    } catch (e) {
      errorToast(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    setBusy(true);
    try {
      await deleteSection(kind, project._id, section.sectionId);
      successToast(`${section.name} deleted`);
      setConfirmDelete(false);
      onChanged();
    } catch (e) {
      errorToast(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const stats = statsFor(kind, detail);

  return (
    <tr className="border-b last:border-0">
      <td className="px-phi-md py-phi-xs">
        {kind === "building" ? (
          <Link href={`/portal/projects/${project._id}/buildings/${section.sectionId}`} className="font-medium text-primary hover:underline">
            {section.name}
          </Link>
        ) : (
          <p className="font-medium">{section.name}</p>
        )}
        {detail?.description && <p className="mt-phi-3xs line-clamp-1 max-w-md text-phi-label text-muted-foreground">{detail.description}</p>}
      </td>
      {stats.map((v, i) => (
        <td key={i} className="num px-phi-xs py-phi-xs text-right text-muted-foreground">
          {loading ? <span className="ml-auto block h-3.5 w-8 animate-pulse rounded bg-fill" /> : v}
        </td>
      ))}
      <td className="px-phi-xs py-phi-xs">
        {section.isCompleted ? (
          <span className="inline-flex items-center gap-phi-2xs text-phi-callout font-medium text-success">
            <CheckCircle2 className="h-3.5 w-3.5" /> Complete
          </span>
        ) : (
          <span className="text-phi-callout text-muted-foreground">In progress</span>
        )}
      </td>
      <td className="w-12 px-phi-2xs py-phi-xs">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" className="text-muted-foreground" disabled={busy} aria-label={`Actions for ${section.name}`}>
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <MoreHorizontal className="h-4 w-4" />}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-44">
            {kind === "building" && (
              <DropdownMenuItem asChild>
                <Link href={`/portal/projects/${project._id}/buildings/${section.sectionId}`}>
                  <Layers className="mr-phi-2xs h-4 w-4" /> Floors and flats
                </Link>
              </DropdownMenuItem>
            )}
            <DropdownMenuItem onSelect={() => onEdit(detail)}>
              <Pencil className="mr-phi-2xs h-4 w-4" /> Edit
            </DropdownMenuItem>
            {canCompleteSection(kind) && (
              <DropdownMenuItem onSelect={toggleComplete}>
                {section.isCompleted ? <RotateCcw className="mr-phi-2xs h-4 w-4" /> : <CheckCircle2 className="mr-phi-2xs h-4 w-4" />}
                {section.isCompleted ? "Reopen" : "Mark complete"}
              </DropdownMenuItem>
            )}
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => setConfirmDelete(true)} className="text-danger focus:bg-danger-soft focus:text-danger">
              <Trash2 className="mr-phi-2xs h-4 w-4" /> Delete
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>

        <AlertDialog open={confirmDelete} onOpenChange={(v) => !busy && setConfirmDelete(v)}>
          <AlertDialogContent className="rounded-phi-card sm:rounded-phi-card sm:max-w-md">
            <AlertDialogHeader>
              <AlertDialogTitle className="text-phi-heading">Delete {section.name}?</AlertDialogTitle>
              <AlertDialogDescription className="text-phi-callout">
                This removes the {SECTION_LABELS[kind].one.toLowerCase()} from {project.name}
                {kind === "building" ? ", including its floors and units" : ""}. This can&apos;t be undone.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel className="p-btn state-layer mt-0" disabled={busy}>
                Cancel
              </AlertDialogCancel>
              <AlertDialogAction
                onClick={(e) => {
                  e.preventDefault();
                  remove();
                }}
                disabled={busy}
                className="p-btn state-layer bg-destructive text-destructive-foreground"
              >
                {busy && <Loader2 className="mr-phi-2xs h-3.5 w-3.5 animate-spin" />}
                Delete
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </td>
    </tr>
  );
}

// ---------------------------------------------------------------------------
// Panel
// ---------------------------------------------------------------------------

export function SectionsPanel({ project, onChanged }: { project: Project; onChanged: () => void }) {
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<{ section: ProjectSection; detail: any } | null>(null);
  const [revision, setRevision] = useState(0);
  const sections = project.section ?? [];

  const changed = () => {
    setRevision((r) => r + 1);
    onChanged();
  };

  const openAdd = () => {
    setEditing(null);
    setDialogOpen(true);
  };

  const groups = KINDS.map((k) => ({ kind: k, items: sections.filter((s) => sectionKind(s.type) === k) })).filter((g) => g.items.length);
  const done = sections.filter((s) => s.isCompleted).length;
  const addButton = (
    <Button onClick={openAdd}>
      <Plus className="mr-phi-2xs h-3.5 w-3.5" /> Add section
    </Button>
  );

  return (
    <div className="space-y-phi-md">
      {sections.length === 0 ? (
        <Panel bodyClassName="p-0">
          <EmptyState
            icon={Layers}
            title="No sections yet"
            description="Break the project into buildings, row houses and other areas. Your team records materials and progress against each one."
            action={addButton}
          />
        </Panel>
      ) : (
        <>
          <div className="flex items-center justify-between gap-phi-md">
            <p className="num text-phi-callout text-muted-foreground">
              {sections.length} section{sections.length === 1 ? "" : "s"} · {done} complete
            </p>
            {addButton}
          </div>
          {groups.map(({ kind, items }) => {
            const Icon = KIND_META[kind].icon;
            return (
              <Panel key={kind} bodyClassName="p-0">
                <div className="scroll-thin overflow-x-auto">
                  <table className="w-full min-w-[560px] text-phi-body">
                    <thead className="bg-muted/50">
                      <tr className="border-b text-left text-phi-label text-muted-foreground">
                        <th className="px-phi-md py-phi-xs font-medium">
                          <span className="inline-flex items-center gap-phi-2xs text-foreground">
                            <Icon className="h-3.5 w-3.5 text-muted-foreground " />
                            {SECTION_LABELS[kind].many}
                            <span className="num font-normal text-muted-foreground">{items.length}</span>
                          </span>
                        </th>
                        {KIND_META[kind].columns.map((c) => (
                          <th key={c} className="w-24 px-phi-xs py-phi-xs text-right font-medium">
                            {c}
                          </th>
                        ))}
                        <th className="w-32 px-phi-xs py-phi-xs font-medium">Status</th>
                        <th className="w-12" />
                      </tr>
                    </thead>
                    <tbody>
                      {items.map((s) => (
                        <SectionRow
                          key={s.sectionId}
                          project={project}
                          section={s}
                          revision={revision}
                          onChanged={changed}
                          onEdit={(detail) => {
                            setEditing({ section: s, detail });
                            setDialogOpen(true);
                          }}
                        />
                      ))}
                    </tbody>
                  </table>
                </div>
              </Panel>
            );
          })}
        </>
      )}

      <SectionDialog project={project} editing={editing} open={dialogOpen} onOpenChange={setDialogOpen} onSaved={changed} />
    </div>
  );
}
