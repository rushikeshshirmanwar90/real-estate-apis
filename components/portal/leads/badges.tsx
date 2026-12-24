import type { Heat, LeadStatus } from "@/lib/leads/types";
import { cn } from "@/lib/utils";

const base = "inline-block whitespace-nowrap rounded border px-phi-2xs py-px text-phi-label font-medium";

const STAGE: Record<LeadStatus, string> = {
  Contacted: "bg-muted text-muted-foreground",
  Interested: "border-brand-100 bg-brand-50 text-brand-ink",
  "Call requested": "border-warning-line bg-warning-soft text-warning",
  "Visit booked": "border-success-line bg-success-soft text-success",
  Later: "bg-muted text-muted-foreground",
  "Not interested": "bg-muted text-muted-foreground",
  Bought: "border-success-line bg-success-soft text-success",
};
export const StageBadge = ({ status }: { status: LeadStatus }) => <span className={cn(base, STAGE[status])}>{status}</span>;

const HEAT: Record<Heat, string> = { Hot: "border-danger-line bg-danger-soft text-danger", Warm: "border-warning-line bg-warning-soft text-warning", Cold: "bg-muted text-muted-foreground" };
export const HeatBadge = ({ heat }: { heat: Heat }) => <span className={cn(base, HEAT[heat])}>{heat}</span>;
