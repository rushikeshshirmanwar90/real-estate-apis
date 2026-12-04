/* eslint-disable @next/next/no-img-element -- logos can come from any host the super-admin used */
import { initials } from "@/lib/portal/api";
import { cn } from "@/lib/utils";

const SIZES = {
  xs: "h-7 w-7 rounded-md text-[10px]",
  sm: "h-10 w-10 rounded-md text-phi-label",
  md: "h-14 w-14 rounded-phi-card text-phi-body",
  lg: "h-20 w-20 rounded-xl text-phi-title3",
};

/** Company logo on a white tile, or the company initials when there is none. */
export function CompanyLogo({
  src,
  name,
  size = "md",
  className,
}: {
  src?: string | null;
  name?: string | null;
  size?: keyof typeof SIZES;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex shrink-0 items-center justify-center overflow-hidden font-semibold",
        src ? "border border-separator bg-surface" : "bg-primary text-primary-foreground",
        SIZES[size],
        className
      )}
    >
      {src ? (
        <img src={src} alt={name ? `${name} logo` : "Company logo"} className="h-full w-full object-contain p-[12%]" />
      ) : (
        <span aria-hidden className="tracking-wide">{initials(name)}</span>
      )}
    </div>
  );
}
