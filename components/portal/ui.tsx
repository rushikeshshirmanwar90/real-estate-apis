"use client";

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { ChevronLeft } from "lucide-react";
import { cn } from "@/lib/utils";

// Layout primitives shared by every portal page. Spacing uses the scale in
// portal.css: components md (16px), gaps between blocks lg (26px), page
// gutters xl (42px) — each level one step above the one it contains.

export function PageHeader({
  title,
  description,
  actions,
  back,
  children,
}: {
  title: React.ReactNode;
  description?: React.ReactNode;
  actions?: React.ReactNode;
  back?: { href: string; label: string };
  children?: React.ReactNode;
}) {
  return (
    <header className="mb-phi-lg">
      {back && (
        <Link
          href={back.href}
          className="-ml-1 mb-phi-xs inline-flex items-center gap-[0.25em] rounded text-phi-callout font-medium text-muted-foreground transition-colors hover:text-foreground"
        >
          <ChevronLeft className="h-[1.128em] w-[1.128em]" />
          {back.label}
        </Link>
      )}
      <div className="flex flex-col gap-phi-md sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <h1 className="text-phi-title2 font-semibold">{title}</h1>
          {description && <p className="mt-phi-3xs text-phi-body text-muted-foreground">{description}</p>}
          {children}
        </div>
        {actions && <div className="flex shrink-0 flex-wrap items-center gap-phi-xs">{actions}</div>}
      </div>
    </header>
  );
}

export function Panel({
  title,
  description,
  actions,
  footer,
  children,
  className,
  bodyClassName,
}: {
  title?: React.ReactNode;
  description?: React.ReactNode;
  actions?: React.ReactNode;
  footer?: React.ReactNode;
  children?: React.ReactNode;
  className?: string;
  bodyClassName?: string;
}) {
  return (
    <section className={cn("overflow-hidden rounded-phi-card border bg-card shadow-phi-sm", className)}>
      {(title || actions) && (
        <div className="flex min-h-[2.618rem] items-center justify-between gap-phi-md border-b px-phi-md py-phi-xs">
          <div className="min-w-0">
            {title && <h2 className="text-phi-heading font-semibold">{title}</h2>}
            {description && <p className="text-phi-subheading text-muted-foreground">{description}</p>}
          </div>
          {actions && <div className="-my-phi-3xs flex shrink-0 items-center gap-phi-xs">{actions}</div>}
        </div>
      )}
      <div className={cn("p-phi-md", bodyClassName)}>{children}</div>
      {footer && <div className="border-t bg-muted/50 px-phi-md py-phi-xs">{footer}</div>}
    </section>
  );
}

/** One row of a settings-style form: explanation on the left, fields on the right. */
export function FormSection({
  title,
  description,
  children,
}: {
  title: string;
  description?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="grid gap-x-phi-xl gap-y-phi-md border-b px-phi-md py-phi-lg last:border-0 sm:px-phi-lg lg:grid-cols-[minmax(0,1fr)_minmax(0,1.618fr)]">
      <div className="max-w-sm">
        <h3 className="text-phi-heading font-semibold">{title}</h3>
        {description && <p className="mt-phi-3xs text-phi-callout text-muted-foreground [line-height:1.5]">{description}</p>}
      </div>
      <div className="min-w-0">{children}</div>
    </div>
  );
}

export function Metric({
  label,
  value,
  sub,
  className,
}: {
  label: string;
  value: React.ReactNode;
  sub?: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("min-w-0", className)}>
      <p className="text-phi-subheading font-medium text-muted-foreground">{label}</p>
      <p className="num mt-phi-2xs truncate text-phi-title1 font-semibold">{value}</p>
      {sub && <p className="mt-phi-3xs truncate text-phi-label text-muted-foreground">{sub}</p>}
    </div>
  );
}

/** A row of metrics separated by hairlines, inside one panel. */
export function MetricStrip({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <div
      className={cn(
        "grid grid-cols-2 overflow-hidden rounded-phi-card border bg-card shadow-phi-sm lg:grid-cols-4",
        "[&>*]:border-separator [&>*]:px-phi-lg [&>*]:py-phi-md [&>*:nth-child(odd)]:border-r lg:[&>*]:border-r lg:[&>*:last-child]:border-r-0 [&>*:nth-child(-n+2)]:border-b lg:[&>*:nth-child(-n+2)]:border-b-0",
        className
      )}
    >
      {children}
    </div>
  );
}

export function Meter({
  value,
  tone = "brand",
  className,
  label,
}: {
  value: number;
  tone?: "brand" | "green" | "amber" | "red";
  className?: string;
  /** Accessible name, e.g. "Progress" */
  label?: string;
}) {
  const color = { brand: "bg-primary", green: "bg-success", amber: "bg-warning", red: "bg-danger" }[tone];
  const v = Math.max(0, Math.min(100, value));
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuenow={Math.round(v)}
      aria-valuemin={0}
      aria-valuemax={100}
      className={cn("h-[0.382rem] overflow-hidden rounded-full bg-fill-strong", className)}
    >
      <div className={cn("h-full rounded-full transition-[width] duration-500", color)} style={{ width: `${v}%` }} />
    </div>
  );
}

export function EmptyState({
  icon: Icon,
  title,
  description,
  action,
  className,
}: {
  icon: React.ElementType;
  title: string;
  description?: string;
  action?: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex flex-col items-center px-phi-lg py-phi-2xl text-center", className)}>
      <div className="flex h-[2.618rem] w-[2.618rem] items-center justify-center rounded-phi-card border bg-card shadow-phi-sm">
        <Icon className="h-[1.272rem] w-[1.272rem] text-muted-foreground" />
      </div>
      <p className="mt-phi-md text-phi-heading font-semibold">{title}</p>
      {description && <p className="mt-phi-3xs max-w-sm text-phi-callout text-muted-foreground [line-height:1.5]">{description}</p>}
      {action && <div className="mt-phi-lg">{action}</div>}
    </div>
  );
}

/** Label/value pairs, e.g. the facts column on a detail page. */
export function DetailList({ items, className }: { items: { label: string; value: React.ReactNode }[]; className?: string }) {
  return (
    <dl className={cn("divide-y divide-separator", className)}>
      {items.map((item) => (
        <div key={item.label} className="flex items-center justify-between gap-phi-md py-phi-xs text-phi-callout first:pt-0 last:pb-0">
          <dt className="shrink-0 text-muted-foreground">{item.label}</dt>
          <dd className="min-w-0 text-right font-medium">{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Inline status message. Snackbar proportions: padding = line-height × 0.272. */
export function Notice({
  tone = "info",
  icon: Icon,
  children,
  className,
}: {
  tone?: "info" | "warning" | "danger" | "success";
  icon?: React.ElementType;
  children: React.ReactNode;
  className?: string;
}) {
  const styles = {
    info: "border-brand-100 bg-brand-50 text-brand-ink",
    warning: "border-warning-line bg-warning-soft text-warning",
    danger: "border-danger-line bg-danger-soft text-danger",
    success: "border-success-line bg-success-soft text-success",
  }[tone];
  return (
    <div
      role={tone === "danger" ? "alert" : "status"}
      className={cn("flex gap-[0.618em] rounded-phi-field border px-[0.786em] py-[0.618em] text-phi-callout [line-height:1.5]", styles, className)}
    >
      {Icon && <Icon className="mt-[0.15em] h-[1.128em] w-[1.128em] shrink-0" />}
      <div className="min-w-0">{children}</div>
    </div>
  );
}

/**
 * Puts a page's primary actions (Save, Cancel…) in the top bar, next to the
 * breadcrumbs, so they stay visible and never sit at the bottom of the window.
 * Renders into the slot the shell provides.
 */
export function HeaderActions({
  status,
  error,
  children,
}: {
  status?: React.ReactNode;
  error?: string | null;
  children: React.ReactNode;
}) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  useEffect(() => setSlot(document.getElementById("portal-header-actions")), []);
  if (!slot) return null;
  return createPortal(
    <div className="flex min-w-0 items-center gap-phi-xs">
      {(error || status) && (
        <p
          role={error ? "alert" : "status"}
          className={cn("hidden min-w-0 truncate text-phi-subheading md:block", error ? "text-danger" : "text-muted-foreground")}
        >
          {error ?? status}
        </p>
      )}
      <div className="flex shrink-0 gap-phi-xs">{children}</div>
    </div>,
    slot
  );
}
