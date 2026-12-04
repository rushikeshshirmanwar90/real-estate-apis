"use client";

import { useCallback, useEffect, useState } from "react";
import { usePortal } from "@/components/portal/portal-provider";
import { ApiError, errorMessage } from "@/lib/portal/api";
import { fetchProject, type Project } from "@/lib/portal/projects";

/** Loads one of the company's projects by id. */
export function useProject(id: string) {
  const { profile } = usePortal();
  const [project, setProject] = useState<Project | null>(null);
  const [error, setError] = useState<{ message: string; notFound: boolean } | null>(null);

  const reload = useCallback(async () => {
    setError(null);
    try {
      setProject(await fetchProject(id, profile.clientId));
    } catch (e) {
      const status = e instanceof ApiError ? e.status : 0;
      setError({ message: errorMessage(e), notFound: status === 404 || status === 400 || status === 403 });
    }
  }, [id, profile.clientId]);

  useEffect(() => {
    reload();
  }, [reload]);

  return { project, setProject, error, reload };
}
