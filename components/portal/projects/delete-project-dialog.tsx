"use client";

import { useState } from "react";
import { AlertTriangle, Loader2 } from "lucide-react";
import { Button } from "@/components/portal/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { successToast } from "@/components/toasts";
import { errorMessage } from "@/lib/portal/api";
import { deleteProject } from "@/lib/portal/projects";

// DELETE /api/project/[id] removes the project and everything under it
// (buildings, sections, materials, activity, customer bookings), so the owner
// has to type the project name to confirm.
export function DeleteProjectDialog({
  project,
  open,
  onOpenChange,
  onDeleted,
}: {
  project: { _id: string; name: string } | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDeleted: () => void;
}) {
  const [typed, setTyped] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const close = (next: boolean) => {
    if (deleting) return;
    if (!next) {
      setTyped("");
      setError(null);
    }
    onOpenChange(next);
  };

  const confirm = async () => {
    if (!project) return;
    setDeleting(true);
    setError(null);
    try {
      await deleteProject(project._id);
      successToast(`"${project.name}" was deleted`);
      setTyped("");
      onOpenChange(false);
      onDeleted();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setDeleting(false);
    }
  };

  const matches = !!project && typed.trim() === project.name.trim();

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="rounded-phi-card sm:rounded-phi-card gap-0 p-0 sm:max-w-md">
        <DialogHeader className="space-y-phi-3xs border-b px-phi-lg py-phi-md text-left">
          <DialogTitle className="text-phi-heading">Delete project</DialogTitle>
          <DialogDescription className="text-phi-callout">This can&apos;t be undone.</DialogDescription>
        </DialogHeader>
        <div className="space-y-phi-md px-phi-lg py-phi-md">
          <div className="flex gap-phi-xs rounded-md border border-danger-line bg-danger-soft px-phi-xs py-phi-xs text-phi-callout text-danger">
            <AlertTriangle className="mt-phi-3xs h-4 w-4 shrink-0" />
            <p>
              Deleting <span className="font-semibold">{project?.name}</span> also removes its buildings, row houses, sections,
              material, labour and cost records, activity history and customer bookings.
            </p>
          </div>
          <div className="space-y-phi-2xs">
            <Label htmlFor="confirm-name" className="text-phi-callout font-normal">
              To confirm, type <span className="font-semibold">{project?.name}</span>
            </Label>
            <Input
              id="confirm-name"
              className="h-9"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              autoComplete="off"
              disabled={deleting}
              onKeyDown={(e) => {
                if (e.key === "Enter" && matches) confirm();
              }}
            />
            {error && <p className="text-phi-callout text-danger">{error}</p>}
          </div>
        </div>
        <DialogFooter className="gap-phi-2xs border-t bg-muted/40 px-phi-lg py-phi-xs sm:gap-0">
          <Button variant="outline" onClick={() => close(false)} disabled={deleting}>
            Cancel
          </Button>
          <Button variant="destructive" onClick={confirm} disabled={!matches || deleting}>
            {deleting && <Loader2 className="mr-phi-2xs h-3.5 w-3.5 animate-spin" />}
            Delete project
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
