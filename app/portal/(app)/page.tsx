"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowRight, Check, FolderKanban, Plus } from "lucide-react";
import { Button } from "@/components/portal/button";
import { CompanyLogo } from "@/components/portal/company-logo";
import { usePortal } from "@/components/portal/portal-provider";
import { ProjectThumb } from "@/components/portal/projects/project-card";
import { StatusBadge } from "@/components/portal/projects/project-status";
import { DetailList, EmptyState, Meter, Metric, MetricStrip, Notice, PageHeader, Panel } from "@/components/portal/ui";
import { licenseStatus, profileChecklist, type LicenseStatus } from "@/lib/portal/api";
import { fetchProjects, formatDate, formatINR, locationOf, statusOf, type ProjectSummary } from "@/lib/portal/projects";
import { cn } from "@/lib/utils";

const licenseText = (s: LicenseStatus) =>
  s.kind === "lifetime"
    ? { value: "Lifetime", sub: "No renewal needed" }
    : s.kind === "active"
      ? { value: `${s.daysLeft} days`, sub: s.expiresAt ? `Expires ${formatDate(s.expiresAt)}` : "Remaining" }
      : s.kind === "expired"
        ? { value: "Expired", sub: s.expiresAt ? `On ${formatDate(s.expiresAt)}` : "Contact Xsite to renew" }
        : { value: "Not set", sub: "Contact Xsite" };

const greeting = () => {
  const h = new Date().getHours();
  return h < 12 ? "Good morning" : h < 17 ? "Good afternoon" : "Good evening";
};

function RecentProjects({ projects }: { projects: ProjectSummary[] | null }) {
  const recent = (projects ?? [])
    .slice()
    .sort((a, b) => new Date(b.updatedAt ?? 0).getTime() - new Date(a.updatedAt ?? 0).getTime())
    .slice(0, 6);

  return (
    <Panel
      title="Projects"
      description="Recently updated sites"
      bodyClassName="p-0"
      actions={
        <Button asChild variant="ghost">
          <Link href="/portal/projects">
            View all <ArrowRight className="ml-phi-3xs h-3.5 w-3.5" />
          </Link>
        </Button>
      }
    >
      {projects && projects.length === 0 ? (
        <EmptyState
          icon={FolderKanban}
          title="No projects yet"
          description="Create a project for each site to track its buildings, team and spending."
          action={
            <Button asChild>
              <Link href="/portal/projects/new">
                <Plus className="mr-phi-2xs h-3.5 w-3.5" /> New project
              </Link>
            </Button>
          }
        />
      ) : (
        <table className="w-full text-phi-body">
          <thead>
            <tr className="border-b text-left text-phi-label text-muted-foreground">
              <th className="px-phi-md py-phi-xs font-medium">Project</th>
              <th className="hidden px-phi-xs py-phi-xs font-medium sm:table-cell">Status</th>
              <th className="hidden px-phi-xs py-phi-xs font-medium md:table-cell">Progress</th>
              <th className="px-phi-md py-phi-xs text-right font-medium">Spent</th>
            </tr>
          </thead>
          <tbody>
            {(projects ? recent : Array.from({ length: 4 }, () => null)).map((p, i) => (
              <tr key={p?._id ?? i} className="group border-b last:border-0">
                {p ? (
                  <>
                    <td className="px-phi-md py-phi-xs">
                      <Link href={`/portal/projects/${p._id}`} className="flex items-center gap-phi-xs">
                        <ProjectThumb src={p.coverImage} name={p.name} className="h-9 w-[3.64rem]" />
                        <span className="min-w-0">
                          <span className="block truncate font-medium group-hover:text-primary">{p.name}</span>
                          <span className="block truncate text-phi-label text-muted-foreground">{locationOf(p) || p.address}</span>
                        </span>
                      </Link>
                    </td>
                    <td className="hidden px-phi-xs py-phi-xs sm:table-cell">
                      <StatusBadge status={statusOf(p)} />
                    </td>
                    <td className="hidden w-40 px-phi-xs py-phi-xs md:table-cell">
                      <div className="flex items-center gap-phi-xs">
                        <Meter value={p.progress || 0} className="flex-1" />
                        <span className="num w-8 text-right text-phi-label text-muted-foreground">{Math.round(p.progress || 0)}%</span>
                      </div>
                    </td>
                    <td className="num whitespace-nowrap px-phi-md py-phi-xs text-right">
                      <span className="font-medium">{formatINR(p.spent, true)}</span>
                      {p.budget ? <span className="block text-phi-label text-muted-foreground">of {formatINR(p.budget, true)}</span> : null}
                    </td>
                  </>
                ) : (
                  <td colSpan={4} className="px-phi-md py-phi-xs">
                    <div className="h-9 animate-pulse rounded bg-fill" />
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Panel>
  );
}

export default function PortalOverviewPage() {
  const { profile } = usePortal();
  const { company, account } = profile;
  const [projects, setProjects] = useState<ProjectSummary[] | null>(null);

  useEffect(() => {
    if (company) fetchProjects().then(setProjects).catch(() => setProjects([]));
  }, [company]);

  const checklist = profileChecklist(company);
  const done = checklist.filter((c) => c.done).length;
  const license = licenseStatus(company);
  const licenseInfo = licenseText(license);
  const list = projects ?? [];
  const active = list.filter((p) => statusOf(p) === "ongoing").length;
  const budget = list.reduce((n, p) => n + (p.budget || 0), 0);
  const spent = list.reduce((n, p) => n + (p.spent || 0), 0);
  // Owners' "name" is the company name, so only greet admins by first name
  const firstName = account.isOwner ? null : (account.name || "").split(" ")[0];

  return (
    <>
      <PageHeader
        title={`${greeting()}${firstName ? `, ${firstName}` : ""}`}
        description={company ? `Here's what's happening at ${company.name}.` : "Let's get your company set up on Xsite."}
        actions={
          company && (
            <Button asChild>
              <Link href="/portal/projects/new">
                <Plus className="mr-phi-2xs h-4 w-4" /> New project
              </Link>
            </Button>
          )
        }
      />

      {!company ? (
        <Panel>
          <EmptyState
            icon={FolderKanban}
            title="Create your company profile"
            description="Add your company's name, logo and contact details. You can add projects once it's set up."
            action={
              <Button asChild>
                <Link href="/portal/company">Create company profile</Link>
              </Button>
            }
          />
        </Panel>
      ) : (
        <div className="space-y-phi-lg">
          {license.kind === "expired" && (
            <Notice tone="danger">Your Xsite license has expired, so your team may lose access. Contact Xsite to renew.</Notice>
          )}
          {license.kind === "active" && license.daysLeft <= 15 && (
            <Notice tone="warning">Your Xsite license ends in {license.daysLeft} days. Contact Xsite to renew without interruption.</Notice>
          )}

          <MetricStrip>
            <Metric label="Active projects" value={projects ? active : "–"} sub={projects ? `${list.length} in total` : " "} />
            <Metric label="Total budget" value={projects ? formatINR(budget, true) : "–"} sub="Across all projects" />
            <Metric
              label="Spent to date"
              value={projects ? formatINR(spent, true) : "–"}
              sub={budget ? `${Math.round((spent / budget) * 100)}% of budget` : "No budgets set"}
            />
            <Metric label="License" value={licenseInfo.value} sub={licenseInfo.sub} />
          </MetricStrip>

          <div className="grid items-start gap-phi-lg lg:grid-cols-[minmax(0,2.618fr)_minmax(17rem,1fr)]">
            <RecentProjects projects={projects} />

            <div className="space-y-phi-lg">
              <Panel
                title="Company"
                actions={
                  <Button asChild variant="ghost">
                    <Link href="/portal/company">Edit</Link>
                  </Button>
                }
              >
                <div className="mb-phi-md flex items-center gap-phi-xs">
                  <CompanyLogo src={company.logo} name={company.name} size="sm" />
                  <div className="min-w-0">
                    <p className="truncate text-phi-body font-semibold">{company.name}</p>
                    <p className="truncate text-phi-label text-muted-foreground">
                      {[company.city, company.state].filter(Boolean).join(", ")}
                    </p>
                  </div>
                </div>
                <DetailList
                  items={[
                    { label: "Email", value: <span className="block truncate">{company.email}</span> },
                    { label: "Phone", value: <span className="num">{company.phoneNumber}</span> },
                    { label: "Member since", value: formatDate(company.createdAt) },
                  ]}
                />
              </Panel>

              {done < checklist.length && (
                <Panel title="Finish setting up" description={`${done} of ${checklist.length} complete`}>
                  <Meter value={(done / checklist.length) * 100} className="mb-phi-md" />
                  <ul className="space-y-phi-xs text-phi-body">
                    {checklist.map((item) => (
                      <li key={item.key} className="flex items-center gap-phi-xs">
                        <span
                          className={cn(
                            "flex h-4 w-4 items-center justify-center rounded-full",
                            item.done ? "bg-success text-white" : "border border-input"
                          )}
                        >
                          {item.done && <Check className="h-2.5 w-2.5 stroke-[3.5]" />}
                        </span>
                        <span className={item.done ? "text-muted-foreground line-through decoration-label-tertiary" : ""}>{item.label}</span>
                      </li>
                    ))}
                  </ul>
                  <Button asChild variant="outline">
                    <Link href="/portal/company">Complete profile</Link>
                  </Button>
                </Panel>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
