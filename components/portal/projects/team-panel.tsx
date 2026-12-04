"use client";

import { useEffect, useMemo, useState } from "react";
import { Check, Loader2, MoreHorizontal, Pencil, Search, UserMinus, UserPlus, Users } from "lucide-react";
import { Button } from "@/components/portal/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useActingUser } from "@/components/portal/portal-provider";
import { successToast, errorToast } from "@/components/toasts";
import { EmptyState, Panel } from "@/components/portal/ui";
import { errorMessage, initials } from "@/lib/portal/api";
import { fetchStaff, formatINR, updateProject, type AssignedStaff, type Project, type StaffMember } from "@/lib/portal/projects";
import { cn } from "@/lib/utils";

const ROLE_LABELS: Record<string, string> = {
  "site-engineer": "Site engineer",
  supervisor: "Supervisor",
  manager: "Manager",
};

const fullName = (s: StaffMember) => `${s.firstName ?? ""} ${s.lastName ?? ""}`.trim() || s.email;

function Avatar({ name }: { name: string }) {
  return (
    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-fill text-phi-caption font-semibold text-label-secondary">
      {initials(name)}
    </span>
  );
}

function parseAmount(v: string): number | null {
  const n = Number(v.replace(/[,\s₹]/g, "") || 0);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

export function TeamPanel({ project, onSaved }: { project: Project; onSaved: (p: Project) => void }) {
  const user = useActingUser();
  const [staff, setStaff] = useState<StaffMember[] | null>(null);
  const [staffError, setStaffError] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const [editing, setEditing] = useState<AssignedStaff | null>(null);
  const [saving, setSaving] = useState<string | null>(null);

  useEffect(() => {
    fetchStaff(project.clientId)
      .then(setStaff)
      .catch((e) => {
        setStaff([]);
        setStaffError(errorMessage(e));
      });
  }, [project.clientId]);

  const assigned = project.assignedStaff ?? [];
  const byId = useMemo(() => new Map((staff ?? []).map((s) => [s._id, s])), [staff]);
  const totalMonthly = assigned.reduce((n, a) => n + (a.monthlyPayment || 0), 0);

  // PUT /api/project/[id] syncs each staff member's assignedProjects from this list
  const save = async (next: AssignedStaff[], message: string, busyKey: string) => {
    setSaving(busyKey);
    try {
      onSaved(await updateProject(project._id, { assignedStaff: next }, user));
      successToast(message);
      return true;
    } catch (e) {
      errorToast(errorMessage(e));
      return false;
    } finally {
      setSaving(null);
    }
  };

  const assignButton = (
    <Button onClick={() => setPicking(true)}>
      <UserPlus className="mr-phi-2xs h-3.5 w-3.5" /> Assign staff
    </Button>
  );

  return (
    <div className="space-y-phi-md">
      {assigned.length === 0 ? (
        <Panel bodyClassName="p-0">
          <EmptyState
            icon={Users}
            title="No one assigned"
            description="Assign site engineers, supervisors and managers from your staff. They'll see this project in their Xsite app."
            action={assignButton}
          />
        </Panel>
      ) : (
        <>
          <div className="flex items-center justify-between gap-phi-md">
            <p className="num text-phi-callout text-muted-foreground">
              {assigned.length} {assigned.length === 1 ? "person" : "people"} · {formatINR(totalMonthly)} per month
            </p>
            {assignButton}
          </div>
          <Panel bodyClassName="p-0">
            <div className="scroll-thin overflow-x-auto">
              <table className="w-full min-w-[620px] text-phi-body">
                <thead className="bg-muted/50">
                  <tr className="border-b text-left text-phi-label text-muted-foreground">
                    <th className="px-phi-md py-phi-xs font-medium">Name</th>
                    <th className="px-phi-xs py-phi-xs font-medium">Role</th>
                    <th className="px-phi-xs py-phi-xs font-medium">Phone</th>
                    <th className="px-phi-xs py-phi-xs text-right font-medium">Monthly pay</th>
                    <th className="w-12" />
                  </tr>
                </thead>
                <tbody>
                  {assigned.map((a) => {
                    const s = byId.get(a._id);
                    return (
                      <tr key={a._id} className="border-b last:border-0">
                        <td className="px-phi-md py-phi-xs">
                          <div className="flex items-center gap-phi-xs">
                            <Avatar name={a.fullName} />
                            <div className="min-w-0">
                              <p className="truncate font-medium">{a.fullName}</p>
                              <p className="truncate text-phi-label text-muted-foreground">
                                {s?.email ?? (staff ? <span className="text-warning">No longer in your staff list</span> : " ")}
                              </p>
                            </div>
                          </div>
                        </td>
                        <td className="px-phi-xs py-phi-xs text-muted-foreground">{s ? (ROLE_LABELS[s.role] ?? s.role) : "—"}</td>
                        <td className="num px-phi-xs py-phi-xs text-muted-foreground">
                          {s?.phoneNumber ? (
                            <a href={`tel:${s.phoneNumber}`} className="hover:text-foreground">
                              {String(s.phoneNumber)}
                            </a>
                          ) : (
                            "—"
                          )}
                        </td>
                        <td className="num px-phi-xs py-phi-xs text-right font-medium">{formatINR(a.monthlyPayment)}</td>
                        <td className="px-phi-2xs py-phi-xs">
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <Button variant="ghost" size="icon" className="text-muted-foreground" disabled={saving === a._id} aria-label={`Actions for ${a.fullName}`}>
                                {saving === a._id ? <Loader2 className="h-4 w-4 animate-spin" /> : <MoreHorizontal className="h-4 w-4" />}
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end" className="w-48">
                              <DropdownMenuItem onSelect={() => setEditing(a)}>
                                <Pencil className="mr-phi-2xs h-4 w-4" /> Change monthly pay
                              </DropdownMenuItem>
                              <DropdownMenuSeparator />
                              <DropdownMenuItem
                                onSelect={() => save(assigned.filter((x) => x._id !== a._id), `${a.fullName} removed from ${project.name}`, a._id)}
                                className="text-danger focus:bg-danger-soft focus:text-danger"
                              >
                                <UserMinus className="mr-phi-2xs h-4 w-4" /> Remove from project
                              </DropdownMenuItem>
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </Panel>
        </>
      )}

      <AssignDialog
        open={picking}
        onOpenChange={setPicking}
        staff={staff}
        staffError={staffError}
        assignedIds={new Set(assigned.map((a) => a._id))}
        saving={saving === "assign"}
        onAssign={async (picked, monthlyPayment) => {
          const additions = picked.map((s) => ({ _id: s._id, fullName: fullName(s), monthlyPayment }));
          const ok = await save(
            [...assigned, ...additions],
            additions.length === 1 ? `${additions[0].fullName} assigned` : `${additions.length} people assigned`,
            "assign"
          );
          if (ok) setPicking(false);
        }}
      />

      <PaymentDialog
        member={editing}
        onOpenChange={(open) => !open && setEditing(null)}
        saving={saving === "payment"}
        onSave={async (amount) => {
          if (!editing) return;
          const ok = await save(
            assigned.map((a) => (a._id === editing._id ? { ...a, monthlyPayment: amount } : a)),
            `Monthly pay updated for ${editing.fullName}`,
            "payment"
          );
          if (ok) setEditing(null);
        }}
      />
    </div>
  );
}

function DialogShell({
  open,
  onOpenChange,
  title,
  description,
  footer,
  children,
  className,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  title: string;
  description: string;
  footer: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={cn("rounded-phi-card sm:rounded-phi-card gap-0 p-0", className)}>
        <DialogHeader className="space-y-phi-3xs border-b px-phi-lg py-phi-md text-left">
          <DialogTitle className="text-phi-heading">{title}</DialogTitle>
          <DialogDescription className="text-phi-callout">{description}</DialogDescription>
        </DialogHeader>
        <div className="px-phi-lg py-phi-md">{children}</div>
        <DialogFooter className="gap-phi-2xs border-t bg-muted/40 px-phi-lg py-phi-xs sm:gap-0">{footer}</DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function AssignDialog({
  open,
  onOpenChange,
  staff,
  staffError,
  assignedIds,
  onAssign,
  saving,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  staff: StaffMember[] | null;
  staffError: string | null;
  assignedIds: Set<string>;
  onAssign: (picked: StaffMember[], monthlyPayment: number) => void;
  saving: boolean;
}) {
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [amount, setAmount] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setQuery("");
      setPicked(new Set());
      setAmount("");
      setError(null);
    }
  }, [open]);

  const available = (staff ?? []).filter((s) => !assignedIds.has(s._id));
  const q = query.trim().toLowerCase();
  const shown = available.filter(
    (s) => !q || fullName(s).toLowerCase().includes(q) || (s.email || "").toLowerCase().includes(q) || (ROLE_LABELS[s.role] || "").toLowerCase().includes(q)
  );

  const toggle = (id: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const submit = () => {
    const value = parseAmount(amount);
    if (value === null) return setError("Enter a valid amount, or leave it empty.");
    onAssign(available.filter((s) => picked.has(s._id)), value);
  };

  return (
    <DialogShell
      open={open}
      onOpenChange={(v) => !saving && onOpenChange(v)}
      title="Assign staff"
      description="Choose who works on this project. They'll see it in their Xsite app."
      className="sm:max-w-[520px]"
      footer={
        <>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>
            Cancel
          </Button>
          <Button onClick={submit} disabled={saving || picked.size === 0}>
            {saving && <Loader2 className="mr-phi-2xs h-3.5 w-3.5 animate-spin" />}
            {picked.size > 1 ? `Assign ${picked.size} people` : "Assign"}
          </Button>
        </>
      }
    >
      {staff === null ? (
        <div className="flex justify-center py-phi-xl">
          <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
        </div>
      ) : available.length === 0 ? (
        <p className="rounded-md bg-muted/60 p-phi-md text-phi-callout text-muted-foreground">
          {staffError
            ? `Couldn't load your staff: ${staffError}`
            : staff.length === 0
              ? "Your company has no staff yet. Add staff from the Xsite app first."
              : "Everyone on your staff is already assigned to this project."}
        </p>
      ) : (
        <div className="space-y-phi-md">
          <div className="overflow-hidden rounded-md border">
            <div className="relative border-b">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search by name, email or role"
                className="h-9 w-full border-0 bg-transparent pl-9 pr-phi-xs text-phi-callout !shadow-none focus:outline-none"
              />
            </div>
            <ul className="scroll-thin max-h-64 overflow-y-auto">
              {shown.map((s) => {
                const on = picked.has(s._id);
                return (
                  <li key={s._id}>
                    <button
                      type="button"
                      onClick={() => toggle(s._id)}
                      aria-pressed={on}
                      className={cn("flex w-full items-center gap-phi-xs px-phi-xs py-phi-2xs text-left transition-colors", on ? "bg-brand-50" : "hover:bg-muted/60")}
                    >
                      <span
                        className={cn(
                          "flex h-4 w-4 shrink-0 items-center justify-center rounded border",
                          on ? "border-primary bg-primary text-white" : "border-input bg-surface"
                        )}
                      >
                        {on && <Check className="h-3 w-3 stroke-[3]" />}
                      </span>
                      <Avatar name={fullName(s)} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-phi-callout font-medium">{fullName(s)}</span>
                        <span className="block truncate text-phi-label text-muted-foreground">{s.email}</span>
                      </span>
                      <span className="shrink-0 text-phi-label text-muted-foreground">{ROLE_LABELS[s.role] ?? s.role}</span>
                    </button>
                  </li>
                );
              })}
              {shown.length === 0 && <li className="px-phi-xs py-phi-lg text-center text-phi-callout text-muted-foreground">No staff match “{query}”.</li>}
            </ul>
          </div>
          <div className="space-y-phi-2xs">
            <Label htmlFor="monthly" className="text-phi-callout font-medium">
              Monthly pay on this project <span className="font-normal text-muted-foreground">(optional)</span>
            </Label>
            <div className="relative w-48">
              <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-phi-body text-muted-foreground">₹</span>
              <Input id="monthly" className="num h-9 pl-phi-lg" inputMode="numeric" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0" />
            </div>
            <p className="text-phi-label text-muted-foreground">Applies to everyone selected. You can change it per person later.</p>
          </div>
          {error && <p className="text-phi-callout text-danger">{error}</p>}
        </div>
      )}
    </DialogShell>
  );
}

function PaymentDialog({
  member,
  onOpenChange,
  onSave,
  saving,
}: {
  member: AssignedStaff | null;
  onOpenChange: (open: boolean) => void;
  onSave: (amount: number) => void;
  saving: boolean;
}) {
  const [amount, setAmount] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (member) {
      setAmount(String(member.monthlyPayment ?? 0));
      setError(null);
    }
  }, [member]);

  const submit = () => {
    const value = parseAmount(amount);
    if (value === null) return setError("Enter a valid amount.");
    onSave(value);
  };

  return (
    <DialogShell
      open={!!member}
      onOpenChange={(v) => !saving && onOpenChange(v)}
      title="Monthly pay"
      description={`What ${member?.fullName ?? ""} is paid each month for this project.`}
      className="sm:max-w-sm"
      footer={
        <>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>
            Cancel
          </Button>
          <Button disabled={saving} onClick={submit}>
            {saving && <Loader2 className="mr-phi-2xs h-3.5 w-3.5 animate-spin" />}
            Save
          </Button>
        </>
      }
    >
      <Label htmlFor="payment" className="text-phi-callout font-medium">Amount</Label>
      <div className="relative mt-phi-2xs">
        <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-phi-body text-muted-foreground">₹</span>
        <Input
          id="payment"
          className="num h-9 pl-phi-lg"
          inputMode="numeric"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && submit()}
          autoFocus
        />
      </div>
      {error && <p className="mt-phi-2xs text-phi-callout text-danger">{error}</p>}
    </DialogShell>
  );
}
