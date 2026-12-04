import Link from "next/link";
import { AlertTriangle, Loader2, RefreshCw, SearchX } from "lucide-react";
import { Button } from "@/components/portal/button";
import { EmptyState, Panel } from "@/components/portal/ui";

/** Loading / not-found / error screens for pages that load a single project. */
export function ProjectLoadState({
  error,
  onRetry,
}: {
  error: { message: string; notFound: boolean } | null;
  onRetry: () => void;
}) {
  if (!error) {
    return (
      <div className="flex min-h-[50vh] items-center justify-center">
        <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" aria-label="Loading project" />
      </div>
    );
  }
  return (
    <Panel className="mx-auto mt-phi-xl max-w-lg" bodyClassName="p-0">
      <EmptyState
        icon={error.notFound ? SearchX : AlertTriangle}
        title={error.notFound ? "Project not found" : "Couldn't load this project"}
        description={error.notFound ? "It may have been deleted, or it belongs to another company." : error.message}
        action={
          <div className="flex gap-phi-2xs">
            <Button asChild variant="outline">
              <Link href="/portal/projects">All projects</Link>
            </Button>
            {!error.notFound && (
              <Button onClick={onRetry}>
                <RefreshCw className="mr-phi-2xs h-3.5 w-3.5" /> Try again
              </Button>
            )}
          </div>
        }
      />
    </Panel>
  );
}
