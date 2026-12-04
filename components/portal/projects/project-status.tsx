import type { ProjectStatus } from "@/lib/portal/projects";
import { cn } from "@/lib/utils";

export const STATUS_STYLES: Record<ProjectStatus, { label: string; dot: string; ring: string }> = {
  ongoing: { label: "Ongoing", dot: "bg-brand-500", ring: "ring-brand-100" },
  upcoming: { label: "Upcoming", dot: "bg-warning", ring: "ring-warning-soft" },
  completed: { label: "Completed", dot: "bg-success", ring: "ring-success-soft" },
};

export function StatusDot({ status, className }: { status: ProjectStatus; className?: string }) {
  const s = STATUS_STYLES[status];
  return <span className={cn("inline-block h-2 w-2 shrink-0 rounded-full ring-[3px]", s.dot, s.ring, className)} aria-hidden />;
}

/** Status as a quiet dot + label. `chip` adds a border for use on photos. */
export function StatusBadge({ status, chip, className }: { status: ProjectStatus; chip?: boolean; className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-phi-2xs whitespace-nowrap text-phi-callout font-medium text-foreground",
        chip && "rounded-md border bg-surface/95 px-phi-2xs py-phi-3xs text-phi-label shadow-phi-sm backdrop-blur",
        className
      )}
    >
      <StatusDot status={status} />
      {STATUS_STYLES[status].label}
    </span>
  );
}
