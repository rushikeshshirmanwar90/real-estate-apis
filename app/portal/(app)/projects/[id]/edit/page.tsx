"use client";

import { useParams } from "next/navigation";
import { ProjectForm } from "@/components/portal/projects/project-form";
import { ProjectLoadState } from "@/components/portal/projects/project-state";
import { useProject } from "@/components/portal/projects/use-project";

export default function EditProjectPage() {
  const { id } = useParams<{ id: string }>();
  const { project, error, reload } = useProject(id);
  if (!project) return <ProjectLoadState error={error} onRetry={reload} />;
  return <ProjectForm project={project} />;
}
