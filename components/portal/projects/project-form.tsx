"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useForm, useWatch } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { Crosshair, ExternalLink, Loader2 } from "lucide-react";
import { Button } from "@/components/portal/button";
import { Form, FormControl, FormDescription, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { usePortal, useActingUser, useBreadcrumb } from "@/components/portal/portal-provider";
import { successToast } from "@/components/toasts";
import { AmenitiesPicker } from "@/components/portal/projects/amenities";
import { ImageGalleryUploader } from "@/components/portal/projects/image-gallery-uploader";
import { StatusDot } from "@/components/portal/projects/project-status";
import { FormSection, HeaderActions, Notice, PageHeader } from "@/components/portal/ui";
import { errorMessage } from "@/lib/portal/api";
import {
  PROJECT_STATUSES,
  createProject,
  fetchStaff,
  formatINR,
  statusOf,
  updateProject,
  type Project,
  type ProjectInput,
  type StaffMember,
} from "@/lib/portal/projects";

const optionalNumber = (check: (n: number) => boolean, message: string) =>
  z.string().trim().refine((v) => v === "" || (!Number.isNaN(Number(v)) && check(Number(v))), message);

const schema = z
  .object({
    name: z.string().trim().min(2, "Project name is required").max(120, "Use at most 120 characters"),
    projectType: z.enum(["ongoing", "upcoming", "completed"]),
    description: z.string().max(2000, "Use at most 2000 characters"),
    images: z.array(z.string()),
    address: z.string().trim().min(1, "Address is required").max(500, "Use at most 500 characters"),
    area: z.string().trim().max(120),
    city: z.string().trim().max(80),
    state: z.string().trim().max(80),
    latitude: optionalNumber((n) => n >= -90 && n <= 90, "Latitude must be between -90 and 90"),
    longitude: optionalNumber((n) => n >= -180 && n <= 180, "Longitude must be between -180 and 180"),
    budget: optionalNumber((n) => n >= 0, "Budget can't be negative"),
    progress: optionalNumber((n) => n >= 0 && n <= 100, "Progress must be between 0 and 100"),
    engineerName: z.string().trim().max(80),
    engineerPhone: z
      .string()
      .trim()
      .refine((v) => v === "" || /^[+\d][\d\s-]{6,17}$/.test(v), "Enter a valid phone number"),
    amenities: z.array(z.object({ name: z.string(), icon: z.string() })),
  })
  .refine((v) => (v.latitude === "") === (v.longitude === ""), {
    message: "Enter both latitude and longitude, or neither",
    path: ["longitude"],
  });

type FormValues = z.infer<typeof schema>;

const str = (n?: number) => (n === undefined || n === null ? "" : String(n));

const toValues = (p?: Project): FormValues => ({
  name: p?.name ?? "",
  projectType: p ? statusOf(p) : "ongoing",
  description: p?.description ?? "",
  images: p?.images ?? [],
  address: p?.address ?? "",
  area: p?.area ?? "",
  city: p?.city ?? "",
  state: p?.state ?? "",
  latitude: str(p?.latitude),
  longitude: str(p?.longitude),
  budget: str(p?.budget),
  progress: str(p?.progress),
  engineerName: p?.siteEngineer?.name ?? "",
  engineerPhone: p?.siteEngineer?.phoneNumber ?? "",
  amenities: p?.amenities ?? [],
});

// null (not undefined) so clearing a field also clears it on the server
const num = (v: string) => (v.trim() === "" ? null : Number(v));

const toInput = (v: FormValues): ProjectInput & { isCompleted: boolean } => ({
  name: v.name.trim(),
  projectType: v.projectType,
  isCompleted: v.projectType === "completed",
  description: v.description.trim(),
  images: v.images,
  address: v.address.trim(),
  area: v.area.trim(),
  city: v.city.trim(),
  state: v.state.trim(),
  latitude: num(v.latitude),
  longitude: num(v.longitude),
  budget: num(v.budget),
  progress: num(v.progress),
  siteEngineer: { name: v.engineerName.trim(), phoneNumber: v.engineerPhone.trim() },
  amenities: v.amenities,
});

const label = "text-phi-callout font-medium";
const optional = <span className="font-normal text-muted-foreground"> (optional)</span>;

export function ProjectForm({ project }: { project?: Project }) {
  const router = useRouter();
  const { profile } = usePortal();
  useBreadcrumb(project?.name);
  const user = useActingUser();
  const editing = !!project;
  const [uploading, setUploading] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [staff, setStaff] = useState<StaffMember[]>([]);
  const [locating, setLocating] = useState(false);

  const form = useForm<FormValues>({
    resolver: zodResolver(schema),
    defaultValues: toValues(project),
    mode: "onTouched",
  });
  const { isDirty, isSubmitting } = form.formState;
  const [lat, lng, budget, progress] = useWatch({ control: form.control, name: ["latitude", "longitude", "budget", "progress"] });

  useEffect(() => {
    fetchStaff(profile.clientId).then(setStaff).catch(() => setStaff([]));
  }, [profile.clientId]);

  useEffect(() => {
    if (!isDirty) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [isDirty]);

  const useMyLocation = () => {
    if (!navigator.geolocation) return;
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        form.setValue("latitude", pos.coords.latitude.toFixed(6), { shouldDirty: true, shouldValidate: true });
        form.setValue("longitude", pos.coords.longitude.toFixed(6), { shouldDirty: true, shouldValidate: true });
        setLocating(false);
      },
      () => setLocating(false),
      { enableHighAccuracy: true, timeout: 10000 }
    );
  };

  const onSubmit = async (values: FormValues) => {
    setSaveError(null);
    try {
      const input = toInput(values);
      if (editing) {
        await updateProject(project._id, input, user);
        successToast("Project saved");
        form.reset(values);
        router.push(`/portal/projects/${project._id}`);
      } else {
        const created = await createProject(profile.clientId, input, user);
        successToast("Project created");
        form.reset(values);
        router.push(`/portal/projects/${created._id}`);
      }
    } catch (e) {
      setSaveError(errorMessage(e));
    }
  };

  const busy = isSubmitting || uploading;
  const engineers = staff.filter((s) => s.role === "site-engineer");
  const mapsUrl =
    lat && lng && !Number.isNaN(Number(lat)) && !Number.isNaN(Number(lng))
      ? `https://www.google.com/maps?q=${Number(lat)},${Number(lng)}`
      : null;
  const progressValue = Math.min(100, Math.max(0, Number(progress) || 0));

  return (
    <Form {...form}>
      <form id="project-form" onSubmit={form.handleSubmit(onSubmit)} noValidate>
        <PageHeader
          back={editing ? { href: `/portal/projects/${project._id}`, label: project.name } : { href: "/portal/projects", label: "Projects" }}
          title={editing ? "Edit project" : "New project"}
          description={
            editing
              ? "Changes appear in the Xsite app as soon as you save."
              : "Start with the basics. You can add buildings, row houses and your team once it's created."
          }
        />

        {saveError && (
          <Notice tone="danger" className="mb-phi-lg md:hidden">
            {saveError}
          </Notice>
        )}

        <div className="overflow-hidden rounded-phi-card border bg-card shadow-phi-sm">
          <FormSection title="Basics" description="The project's name, its current stage and a short summary.">
            <div className="grid gap-phi-md sm:grid-cols-[minmax(0,1fr)_180px]">
              <FormField
                control={form.control}
                name="name"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel className={label}>Project name</FormLabel>
                    <FormControl>
                      <Input className="h-9" placeholder="Green Valley Residency" autoFocus={!editing} {...field} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="projectType"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel className={label}>Status</FormLabel>
                    <Select value={field.value} onValueChange={field.onChange}>
                      <FormControl>
                        <SelectTrigger className="h-9">
                          <SelectValue />
                        </SelectTrigger>
                      </FormControl>
                      <SelectContent>
                        {PROJECT_STATUSES.map((s) => (
                          <SelectItem key={s.value} value={s.value}>
                            <span className="flex items-center gap-phi-xs">
                              <StatusDot status={s.value} />
                              {s.label}
                            </span>
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="description"
                render={({ field }) => (
                  <FormItem className="sm:col-span-2">
                    <FormLabel className={label}>Description{optional}</FormLabel>
                    <FormControl>
                      <Textarea rows={4} className="resize-y" placeholder="Type of homes, configuration, highlights…" {...field} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </div>
          </FormSection>

          <FormSection title="Photos" description="The first photo is the cover in the portal and the Xsite app. Use the arrows to reorder.">
            <FormField
              control={form.control}
              name="images"
              render={({ field }) => (
                <FormItem>
                  <ImageGalleryUploader
                    value={field.value}
                    onChange={(urls) => form.setValue("images", urls, { shouldDirty: true })}
                    onUploadingChange={setUploading}
                  />
                </FormItem>
              )}
            />
          </FormSection>

          <FormSection title="Location" description="Where the site is. Coordinates let your team open it directly in Maps.">
            <div className="grid gap-phi-md sm:grid-cols-3">
              <FormField
                control={form.control}
                name="address"
                render={({ field }) => (
                  <FormItem className="sm:col-span-3">
                    <FormLabel className={label}>Site address</FormLabel>
                    <FormControl>
                      <Textarea rows={2} className="resize-none" placeholder="Survey number, street, landmark and PIN code" {...field} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              {(
                [
                  { key: "area", title: "Locality", placeholder: "Baner" },
                  { key: "city", title: "City", placeholder: "Pune" },
                  { key: "state", title: "State", placeholder: "Maharashtra" },
                ] as const
              ).map(({ key, title, placeholder }) => (
                <FormField
                  key={key}
                  control={form.control}
                  name={key}
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel className={label}>{title}</FormLabel>
                      <FormControl>
                        <Input className="h-9" placeholder={placeholder} {...field} />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              ))}
              <FormField
                control={form.control}
                name="latitude"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel className={label}>Latitude{optional}</FormLabel>
                    <FormControl>
                      <Input className="num h-9" inputMode="decimal" placeholder="18.559000" {...field} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="longitude"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel className={label}>Longitude{optional}</FormLabel>
                    <FormControl>
                      <Input className="num h-9" inputMode="decimal" placeholder="73.786800" {...field} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <div className="flex items-end gap-phi-3xs">
                <Button type="button" variant="outline" onClick={useMyLocation} disabled={locating}>
                  {locating ? <Loader2 className="mr-phi-2xs h-3.5 w-3.5 animate-spin" /> : <Crosshair className="mr-phi-2xs h-3.5 w-3.5" />}
                  Use my location
                </Button>
                {mapsUrl && (
                  <Button type="button" variant="ghost" size="icon" asChild>
                    <a href={mapsUrl} target="_blank" rel="noreferrer" aria-label="Open in Google Maps" title="Open in Google Maps">
                      <ExternalLink className="h-4 w-4" />
                    </a>
                  </Button>
                )}
              </div>
            </div>
          </FormSection>

          <FormSection
            title="Budget and progress"
            description="Spending is tracked automatically from the materials and equipment your team records in the app."
          >
            <div className="grid gap-phi-md sm:grid-cols-2">
              <FormField
                control={form.control}
                name="budget"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel className={label}>Total budget{optional}</FormLabel>
                    <div className="relative">
                      <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-phi-body text-muted-foreground">₹</span>
                      <FormControl>
                        <Input className="num h-9 pl-phi-lg" inputMode="numeric" placeholder="25000000" {...field} />
                      </FormControl>
                    </div>
                    <FormDescription className="num text-phi-label">
                      {budget && !Number.isNaN(Number(budget))
                        ? `${formatINR(Number(budget))} · ${formatINR(Number(budget), true)}`
                        : "Enter the amount in rupees."}
                    </FormDescription>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="progress"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel className={label}>Construction progress</FormLabel>
                    <div className="flex h-9 items-center gap-phi-xs">
                      <input
                        type="range"
                        min={0}
                        max={100}
                        step={5}
                        value={progressValue}
                        onChange={(e) => form.setValue("progress", e.target.value, { shouldDirty: true })}
                        className="h-1.5 flex-1 cursor-pointer accent-primary"
                        aria-label="Progress slider"
                      />
                      <div className="relative w-20">
                        <FormControl>
                          <Input className="num h-9 pr-phi-lg text-right" inputMode="numeric" placeholder="0" {...field} />
                        </FormControl>
                        <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-phi-body text-muted-foreground">%</span>
                      </div>
                    </div>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </div>
          </FormSection>

          <FormSection title="Site engineer" description="The person your team and customers contact on site.">
            <div className="grid gap-phi-md sm:grid-cols-2">
              {engineers.length > 0 && (
                <div className="sm:col-span-2">
                  <p className="mb-phi-2xs text-phi-label text-muted-foreground">Fill in from your staff</p>
                  <div className="flex flex-wrap gap-phi-2xs">
                    {engineers.map((s) => {
                      const name = `${s.firstName} ${s.lastName}`.trim();
                      return (
                        <button
                          key={s._id}
                          type="button"
                          className="h-7 rounded-md border px-phi-xs text-phi-callout transition-colors hover:bg-muted"
                          onClick={() => {
                            form.setValue("engineerName", name, { shouldDirty: true, shouldValidate: true });
                            form.setValue("engineerPhone", s.phoneNumber ? String(s.phoneNumber) : "", {
                              shouldDirty: true,
                              shouldValidate: true,
                            });
                          }}
                        >
                          {name}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
              <FormField
                control={form.control}
                name="engineerName"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel className={label}>Name</FormLabel>
                    <FormControl>
                      <Input className="h-9" placeholder="Full name" {...field} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="engineerPhone"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel className={label}>Phone</FormLabel>
                    <FormControl>
                      <Input className="num h-9" type="tel" inputMode="tel" placeholder="9876543210" {...field} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </div>
          </FormSection>

          <FormSection title="Amenities" description="Facilities that come with this project.">
            <FormField
              control={form.control}
              name="amenities"
              render={({ field }) => (
                <FormItem>
                  <AmenitiesPicker value={field.value} onChange={(v) => form.setValue("amenities", v, { shouldDirty: true })} />
                </FormItem>
              )}
            />
          </FormSection>
        </div>

        <HeaderActions
          error={saveError}
          status={
            uploading
              ? "Uploading photos…"
              : editing
                ? isDirty
                  ? "You have unsaved changes."
                  : "No changes yet."
                : "Project name and site address are required."
          }
        >
          <Button type="button" variant="outline" disabled={isSubmitting} onClick={() => router.back()}>
            Cancel
          </Button>
          <Button type="submit" form="project-form" className="min-w-[120px]" disabled={busy || (editing && !isDirty)}>
            {isSubmitting && <Loader2 className="mr-phi-2xs h-3.5 w-3.5 animate-spin" />}
            {editing ? "Save changes" : "Create project"}
          </Button>
        </HeaderActions>
      </form>
    </Form>
  );
}
