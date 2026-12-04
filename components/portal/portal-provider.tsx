"use client";

import { createContext, useCallback, useContext, useEffect, useState } from "react";
import Image from "next/image";
import { useRouter } from "next/navigation";
import { AlertTriangle, Loader2, LogOut, RefreshCw } from "lucide-react";
import { Button } from "@/components/portal/button";
import {
  ApiError,
  clearToken,
  errorMessage,
  fetchCompanyProfile,
  getToken,
  type Company,
  type CompanyProfile,
} from "@/lib/portal/api";

interface PortalContextValue {
  profile: CompanyProfile;
  setCompany: (company: Company) => void;
  signOut: () => void;
  /** Label for the last breadcrumb (e.g. a project's name), set by the page */
  pageTitle: string | null;
  setPageTitle: (title: string | null) => void;
}

const PortalContext = createContext<PortalContextValue | null>(null);

export const usePortal = () => {
  const ctx = useContext(PortalContext);
  if (!ctx) throw new Error("usePortal must be used inside <PortalProvider>");
  return ctx;
};

/** The signed-in person, as the activity log records them on project changes. */
export const useActingUser = () => {
  const { account } = usePortal().profile;
  return { userId: account.userId, fullName: account.name || account.email, email: account.email };
};

/** Names the current page in the breadcrumbs, e.g. useBreadcrumb(project?.name). */
export const useBreadcrumb = (title: string | null | undefined) => {
  const { setPageTitle } = usePortal();
  useEffect(() => {
    setPageTitle(title ?? null);
    return () => setPageTitle(null);
  }, [title, setPageTitle]);
};

function FullScreen({ children }: { children: React.ReactNode }) {
  return <div className="flex min-h-screen items-center justify-center bg-canvas p-phi-lg">{children}</div>;
}

/** Loads the signed-in account's company; sends anyone not signed in to /portal/login. */
export function PortalProvider({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const [profile, setProfile] = useState<CompanyProfile | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pageTitle, setPageTitle] = useState<string | null>(null);

  const signOut = useCallback(() => {
    clearToken();
    router.replace("/portal/login");
  }, [router]);

  const load = useCallback(async () => {
    if (!getToken()) {
      router.replace("/portal/login");
      return;
    }
    setError(null);
    try {
      setProfile(await fetchCompanyProfile());
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        signOut();
        return;
      }
      setError(errorMessage(e));
    }
  }, [router, signOut]);

  useEffect(() => {
    load();
  }, [load]);

  const setCompany = useCallback(
    (company: Company) => setProfile((p) => (p ? { ...p, company } : p)),
    []
  );

  if (error) {
    return (
      <FullScreen>
        <div className="w-full max-w-sm rounded-phi-card border bg-card p-phi-lg shadow-phi-sm">
          <AlertTriangle className="h-5 w-5 text-warning" />
          <h1 className="mt-phi-xs text-phi-heading font-semibold">We couldn&apos;t open your portal</h1>
          <p className="mt-phi-3xs text-phi-body text-muted-foreground">{error}</p>
          <div className="mt-phi-md flex gap-phi-2xs">
            <Button onClick={load}>
              <RefreshCw className="mr-phi-2xs h-3.5 w-3.5" /> Try again
            </Button>
            <Button variant="outline" onClick={signOut}>
              <LogOut className="mr-phi-2xs h-3.5 w-3.5" /> Sign out
            </Button>
          </div>
        </div>
      </FullScreen>
    );
  }

  if (!profile) {
    return (
      <FullScreen>
        <div className="flex flex-col items-center gap-phi-md">
          <Image src="/images/xsite/logo.png" alt="Xsite" width={36} height={36} className="h-9 w-9 object-contain" priority />
          <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" aria-label="Loading" />
        </div>
      </FullScreen>
    );
  }

  return (
    <PortalContext.Provider value={{ profile, setCompany, signOut, pageTitle, setPageTitle }}>
      {children}
    </PortalContext.Provider>
  );
}
