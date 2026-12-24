"use client";

import { useCallback, useEffect, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  Building2,
  ChevronRight,
  ChevronsUpDown,
  FolderKanban,
  LayoutGrid,
  LifeBuoy,
  LogOut,
  Menu,
  MessagesSquare,
  PanelLeft,
  Plus,
  UserRound,
} from "lucide-react";
import { Button } from "@/components/portal/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { CompanyLogo } from "@/components/portal/company-logo";
import { usePortal } from "@/components/portal/portal-provider";
import { initials } from "@/lib/portal/api";
import { cn } from "@/lib/utils";

const NAV = [
  {
    label: "Workspace",
    items: [
      { href: "/portal", label: "Overview", icon: LayoutGrid },
      { href: "/portal/projects", label: "Projects", icon: FolderKanban },
      { href: "/portal/leads", label: "Leads", icon: MessagesSquare },
    ],
  },
  {
    label: "Company",
    items: [{ href: "/portal/company", label: "Company profile", icon: Building2 }],
  },
];

const SIDEBAR_KEY = "xsite_portal_sidebar";
const isActive = (pathname: string, href: string) => (href === "/portal" ? pathname === href : pathname.startsWith(href));

// Sidebar rows use the menu-item proportions: padY 0.44em, icon side = padY,
// text side 1em, gap 0.414em, radius = padY → 28px rows at 13.2px.
const row = "flex items-center gap-[0.414em] rounded-[0.44em] py-[0.44em] pl-[0.44em] pr-[1em] text-phi-callout";

function CompanyHeader() {
  const { profile } = usePortal();
  const company = profile.company;
  return (
    <Link href="/portal/company" className={cn(row, "state-layer group pr-[0.44em]")}>
      <CompanyLogo src={company?.logo} name={company?.name} size="xs" />
      <span className="min-w-0 flex-1">
        <span className="block truncate font-semibold">{company?.name || "Your company"}</span>
        <span className="block truncate text-phi-label text-muted-foreground">Owner portal</span>
      </span>
      <ChevronsUpDown className="h-[1.128em] w-[1.128em] shrink-0 text-label-tertiary opacity-0 transition-opacity group-hover:opacity-100" />
    </Link>
  );
}

function Nav({ onNavigate }: { onNavigate?: () => void }) {
  const pathname = usePathname();
  return (
    <nav aria-label="Main" className="space-y-phi-lg">
      {NAV.map((group) => (
        <div key={group.label}>
          <p className="mb-phi-3xs px-[0.44rem] text-phi-caption font-semibold uppercase tracking-[0.062em] text-muted-foreground">{group.label}</p>
          <ul className="space-y-px">
            {group.items.map(({ href, label, icon: Icon }) => {
              const active = isActive(pathname, href);
              return (
                <li key={href}>
                  <Link
                    href={href}
                    onClick={onNavigate}
                    aria-current={active ? "page" : undefined}
                    className={cn(
                      row,
                      "font-medium",
                      active ? "bg-surface text-foreground shadow-phi-sm" : "state-layer text-label-secondary hover:text-foreground"
                    )}
                  >
                    <Icon className={cn("h-[1.272em] w-[1.272em] shrink-0", active ? "text-primary" : "text-muted-foreground")} />
                    {label}
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </nav>
  );
}

function UserMenu() {
  const { profile, signOut } = usePortal();
  const { account } = profile;
  const name = account.name || account.email;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button className={cn(row, "state-layer w-full pr-[0.44em] text-left")}>
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-foreground text-phi-caption font-semibold text-background">
            {initials(name)}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate font-medium">{name}</span>
            <span className="block truncate text-phi-label text-muted-foreground">{account.isOwner ? "Owner" : "Admin"}</span>
          </span>
          <ChevronsUpDown className="h-[1.128em] w-[1.128em] shrink-0 text-label-tertiary" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" className="w-[14.5rem]">
        <DropdownMenuLabel className="font-normal">
          <p className="truncate text-phi-callout font-medium">{name}</p>
          <p className="truncate text-phi-label text-muted-foreground">{account.email}</p>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          <Link href="/portal/company">
            <UserRound /> Company profile
          </Link>
        </DropdownMenuItem>
        <DropdownMenuItem asChild>
          <a href="/support" target="_blank" rel="noreferrer">
            <LifeBuoy /> Help and support
          </a>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={signOut}>
          <LogOut /> Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function SidebarContent({ onNavigate }: { onNavigate?: () => void }) {
  return (
    <div className="flex h-full flex-col gap-phi-lg px-phi-xs py-phi-xs">
      <div className="space-y-phi-xs">
        <CompanyHeader />
        <Button asChild variant="outline" className="w-full justify-start">
          <Link href="/portal/projects/new" onClick={onNavigate}>
            <Plus /> New project
          </Link>
        </Button>
      </div>
      <div className="scroll-thin flex-1 overflow-y-auto">
        <Nav onNavigate={onNavigate} />
      </div>
      <div className="space-y-phi-2xs border-t border-separator pt-phi-xs">
        <p className="flex items-center gap-[0.414em] px-[0.44rem] text-phi-label text-muted-foreground">
          <Image src="/images/xsite/logo.png" alt="" width={14} height={14} className="h-3.5 w-3.5 object-contain" />
          Powered by Xsite
        </p>
        <UserMenu />
      </div>
    </div>
  );
}

function Breadcrumbs() {
  const pathname = usePathname();
  const { pageTitle } = usePortal();
  const parts = pathname.replace(/^\/portal\/?/, "").split("/").filter(Boolean);

  const crumbs: { label: string; href?: string }[] = [];
  if (parts.length === 0) crumbs.push({ label: "Overview" });
  else if (parts[0] === "company") crumbs.push({ label: "Company profile" });
  else if (parts[0] === "leads") {
    crumbs.push({ label: "Leads", href: parts[1] ? "/portal/leads" : undefined });
    if (parts[1]) crumbs.push({ label: pageTitle || "Lead" });
  } else if (parts[0] === "projects") {
    crumbs.push({ label: "Projects", href: parts.length > 1 ? "/portal/projects" : undefined });
    if (parts[1] === "new") crumbs.push({ label: "New project" });
    else if (parts[1]) {
      // On a building's page the page title is the building, not the project
      const inBuilding = parts[2] === "buildings";
      crumbs.push({ label: (!inBuilding && pageTitle) || "Project", href: parts[2] ? `/portal/projects/${parts[1]}` : undefined });
      if (parts[2] === "edit") crumbs.push({ label: "Edit" });
      if (inBuilding) crumbs.push({ label: pageTitle || "Building" });
    }
  }

  return (
    <nav aria-label="Breadcrumb" className="min-w-0">
      <ol className="flex min-w-0 items-center gap-[0.414em] text-phi-callout">
        {crumbs.map((c, i) => (
          <li key={i} className="flex min-w-0 items-center gap-[0.414em]">
            {i > 0 && <ChevronRight className="h-[1.128em] w-[1.128em] shrink-0 text-label-tertiary" aria-hidden />}
            {c.href ? (
              <Link href={c.href} className="truncate rounded text-muted-foreground transition-colors hover:text-foreground">
                {c.label}
              </Link>
            ) : (
              <span aria-current="page" className="truncate font-medium">
                {c.label}
              </span>
            )}
          </li>
        ))}
      </ol>
    </nav>
  );
}

export function PortalShell({ children }: { children: React.ReactNode }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);

  useEffect(() => {
    try {
      setCollapsed(localStorage.getItem(SIDEBAR_KEY) === "hidden");
    } catch {
      /* ignore */
    }
  }, []);

  const toggleSidebar = useCallback(() => {
    setCollapsed((c) => {
      try {
        localStorage.setItem(SIDEBAR_KEY, c ? "shown" : "hidden");
      } catch {
        /* ignore */
      }
      return !c;
    });
  }, []);

  // ⌘\ / Ctrl+\ shows or hides the sidebar (on phones it opens the menu)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "\\" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        if (window.matchMedia("(min-width: 1024px)").matches) toggleSidebar();
        else setMenuOpen((o) => !o);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggleSidebar]);

  return (
    <div className="min-h-screen bg-canvas">
      <a href="#portal-main" className="skip-link">
        Skip to content
      </a>

      <aside
        aria-label="Sidebar"
        className={cn(
          "fixed inset-y-0 left-0 hidden w-[15.5rem] transition-transform duration-200 ease-out lg:block",
          collapsed && "-translate-x-full"
        )}
        // `inert` keeps the hidden sidebar out of the tab order (not yet in React 18 types)
        {...({ inert: collapsed } as Record<string, unknown>)}
      >
        <SidebarContent />
      </aside>

      <Sheet open={menuOpen} onOpenChange={setMenuOpen}>
        <SheetContent side="left" className="w-[17rem] border-separator bg-canvas p-0">
          <SheetTitle className="sr-only">Navigation</SheetTitle>
          <SidebarContent onNavigate={() => setMenuOpen(false)} />
        </SheetContent>
      </Sheet>

      <div className={cn("transition-[padding] duration-200 ease-out lg:p-phi-2xs", collapsed ? "lg:pl-phi-2xs" : "lg:pl-[15.5rem]")}>
        <div className="min-h-screen bg-surface lg:min-h-[calc(100vh-0.764rem)] lg:rounded-phi-frame lg:border lg:border-separator lg:shadow-phi-sm">
          <header className="sticky top-0 z-30 flex h-[2.618rem] items-center gap-phi-xs border-b border-separator bg-surface/90 px-phi-md backdrop-blur lg:rounded-t-phi-frame lg:px-phi-lg">
            <Button variant="ghost" size="icon" className="-ml-[0.486em] lg:hidden" aria-label="Open menu" onClick={() => setMenuOpen(true)}>
              <Menu />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="-ml-[0.486em] hidden text-muted-foreground lg:inline-flex"
              aria-label={collapsed ? "Show sidebar" : "Hide sidebar"}
              aria-pressed={!collapsed}
              title={`${collapsed ? "Show" : "Hide"} sidebar (Ctrl+\\)`}
              onClick={toggleSidebar}
            >
              <PanelLeft />
            </Button>
            <Breadcrumbs />
            <div id="portal-header-actions" className="ml-auto flex min-w-0 items-center" />
          </header>
          <main id="portal-main" tabIndex={-1} className="mx-auto max-w-[73.75rem] px-phi-md py-phi-lg focus:outline-none sm:px-phi-lg lg:px-phi-xl lg:py-phi-xl">
            {children}
          </main>
        </div>
      </div>
    </div>
  );
}
