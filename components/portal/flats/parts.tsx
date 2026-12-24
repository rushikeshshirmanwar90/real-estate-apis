"use client";

import { useId } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/portal/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { UnitStatus } from "@/lib/utils/flats";
import { cn } from "@/lib/utils";

// Pieces shared by the floors-and-flats dialogs.

export function FormDialog({
  open,
  onClose,
  title,
  description,
  error,
  busy,
  disabled,
  submitLabel,
  onSubmit,
  destructive,
  wide,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  error?: string | null;
  busy?: boolean;
  disabled?: boolean;
  submitLabel?: string;
  onSubmit?: () => void;
  destructive?: boolean;
  wide?: boolean;
  children?: React.ReactNode;
}) {
  return (
    <Dialog open={open} onOpenChange={(v) => !v && !busy && onClose()}>
      <DialogContent className={cn("rounded-phi-card sm:rounded-phi-card max-h-[90vh] gap-0 overflow-y-auto p-0", wide ? "sm:max-w-[720px]" : "sm:max-w-[480px]")}>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!busy && !disabled) onSubmit?.();
          }}
        >
          <DialogHeader className="space-y-phi-3xs border-b px-phi-lg py-phi-md text-left">
            <DialogTitle className="text-phi-heading">{title}</DialogTitle>
            <DialogDescription className={cn("text-phi-callout", !description && "sr-only")}>{description ?? title}</DialogDescription>
          </DialogHeader>
          {(children || error) && (
            <div className="space-y-phi-md px-phi-lg py-phi-md">
              {children}
              {error && <p role="alert" className="text-phi-callout text-danger">{error}</p>}
            </div>
          )}
          <DialogFooter className="gap-phi-2xs border-t bg-muted/40 px-phi-lg py-phi-xs sm:gap-0">
            <Button type="button" variant="outline" onClick={onClose} disabled={busy}>
              {submitLabel ? "Cancel" : "Close"}
            </Button>
            {submitLabel && (
              <Button type="submit" variant={destructive ? "destructive" : "default"} disabled={busy || disabled}>
                {busy && <Loader2 className="mr-phi-2xs h-3.5 w-3.5 animate-spin" />}
                {submitLabel}
              </Button>
            )}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function TextField({
  label,
  value,
  onChange,
  hint,
  numeric,
  className,
  ...rest
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  hint?: string;
  numeric?: boolean;
  className?: string;
} & Omit<React.InputHTMLAttributes<HTMLInputElement>, "onChange" | "value">) {
  const id = useId();
  return (
    <div className={cn("space-y-phi-2xs", className)}>
      <Label htmlFor={id} className="text-phi-callout font-medium">{label}</Label>
      <Input id={id} className={cn("h-9", numeric && "num")} inputMode={numeric ? "decimal" : undefined} value={value} onChange={(e) => onChange(e.target.value)} {...rest} />
      {hint && <p className="text-phi-label text-muted-foreground">{hint}</p>}
    </div>
  );
}

const NONE = "none";

/** With `empty`, an extra first choice stands for "" (Radix doesn't allow empty values). */
export function SelectField({
  label,
  value,
  onChange,
  options,
  empty,
  className,
  disabled,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  options: readonly string[];
  empty?: string;
  className?: string;
  disabled?: boolean;
}) {
  const id = useId();
  return (
    <div className={cn("space-y-phi-2xs", className)}>
      <Label htmlFor={id} className="text-phi-callout font-medium">{label}</Label>
      <Select value={value || (empty ? NONE : "")} onValueChange={(v) => onChange(v === NONE ? "" : v)} disabled={disabled}>
        <SelectTrigger id={id} className="h-9">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {empty && <SelectItem value={NONE}>{empty}</SelectItem>}
          {options.map((o) => (
            <SelectItem key={o} value={o}>{o}</SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

const STATUS_CLASS: Record<UnitStatus, string> = {
  Available: "border-success-line bg-success-soft text-success",
  Reserved: "border-warning-line bg-warning-soft text-warning",
  Booked: "border-brand-100 bg-brand-50 text-brand-ink",
  Sold: "bg-muted text-muted-foreground",
};

export function FlatStatusBadge({ status }: { status: UnitStatus }) {
  return <span className={cn("inline-block rounded border px-phi-2xs py-px text-phi-label font-medium", STATUS_CLASS[status])}>{status}</span>;
}

/** "65,00,000" and "6500000" both work; blank is null; anything else is NaN. */
export const toNumber = (v: string): number | null => (v.trim() === "" ? null : Number(v.replace(/[,\s₹]/g, "")));
