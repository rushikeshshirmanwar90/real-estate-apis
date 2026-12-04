"use client";

import { useEffect, useMemo, useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { Loader2, Lock } from "lucide-react";
import { Button } from "@/components/portal/button";
import { Form, FormControl, FormDescription, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { LogoUploader } from "@/components/portal/logo-uploader";
import { usePortal } from "@/components/portal/portal-provider";
import { FormSection, HeaderActions, Notice, PageHeader } from "@/components/portal/ui";
import { successToast } from "@/components/toasts";
import { errorMessage, saveCompanyProfile, type Company } from "@/lib/portal/api";

// Mirrors the checks in app/api/company-profile/route.ts
const makeSchema = (creating: boolean) =>
  z.object({
    logo: z.string(),
    name: z.string().trim().min(2, "Company name is required").max(120, "Use at most 120 characters"),
    email: creating
      ? z.string().trim().min(1, "Company email is required").email("Enter a valid email address")
      : z.string(),
    phoneNumber: z
      .string()
      .trim()
      .refine((v) => {
        const digits = v.replace(/\D/g, "");
        return digits.length >= 7 && digits.length <= 15;
      }, "Enter a valid phone number (7–15 digits)"),
    address: z.string().trim().min(1, "Address is required").max(500, "Use at most 500 characters"),
    city: z.string().trim().min(1, "City is required").max(80, "Use at most 80 characters"),
    state: z.string().trim().min(1, "State is required").max(80, "Use at most 80 characters"),
  });

type FormValues = z.infer<ReturnType<typeof makeSchema>>;

const toValues = (company: Company | null): FormValues => ({
  logo: company?.logo ?? "",
  name: company?.name ?? "",
  email: company?.email ?? "",
  phoneNumber: company?.phoneNumber ? String(company.phoneNumber) : "",
  address: company?.address ?? "",
  city: company?.city ?? "",
  state: company?.state ?? "",
});

const label = "text-phi-callout font-medium";

export default function CompanyProfilePage() {
  const { profile, setCompany } = usePortal();
  const creating = !profile.company;
  const schema = useMemo(() => makeSchema(creating), [creating]);
  const [uploading, setUploading] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const form = useForm<FormValues>({
    resolver: zodResolver(schema),
    defaultValues: toValues(profile.company),
    mode: "onTouched",
  });
  const { isDirty, isSubmitting } = form.formState;

  // Warn before leaving the page with unsaved changes
  useEffect(() => {
    if (!isDirty) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [isDirty]);

  const onSubmit = async (values: FormValues) => {
    setSaveError(null);
    try {
      const saved = await saveCompanyProfile({
        name: values.name,
        phoneNumber: values.phoneNumber,
        address: values.address,
        city: values.city,
        state: values.state,
        logo: values.logo,
        ...(creating ? { email: values.email } : {}),
      });
      setCompany(saved);
      form.reset(toValues(saved));
      successToast(creating ? "Company profile created" : "Changes saved");
    } catch (e) {
      setSaveError(errorMessage(e));
    }
  };

  const busy = isSubmitting || uploading;

  return (
    <Form {...form}>
      <form id="company-form" onSubmit={form.handleSubmit(onSubmit)} noValidate>
        <PageHeader
          title={creating ? "Create company profile" : "Company profile"}
          description="How your company appears to your team and customers across Xsite."
        />

        {saveError && (
          <Notice tone="danger" className="mb-phi-lg md:hidden">
            {saveError}
          </Notice>
        )}

        <div className="overflow-hidden rounded-phi-card border bg-card shadow-phi-sm">
          <FormSection title="Logo" description="Shown in the Xsite app, on reports and on documents you share.">
            <FormField
              control={form.control}
              name="logo"
              render={({ field }) => (
                <FormItem>
                  <LogoUploader
                    value={field.value}
                    companyName={form.watch("name")}
                    onChange={(url) => form.setValue("logo", url, { shouldDirty: true })}
                    onUploadingChange={setUploading}
                    disabled={isSubmitting}
                  />
                </FormItem>
              )}
            />
          </FormSection>

          <FormSection title="Company details" description="Your registered business name and main contact details.">
            <div className="grid gap-phi-md sm:grid-cols-2">
              <FormField
                control={form.control}
                name="name"
                render={({ field }) => (
                  <FormItem className="sm:col-span-2">
                    <FormLabel className={label}>Company name</FormLabel>
                    <FormControl>
                      <Input className="h-9" placeholder="Sunrise Developers Pvt. Ltd." autoComplete="organization" {...field} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="email"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel className={label}>Email</FormLabel>
                    <div className="relative">
                      <FormControl>
                        <Input
                          type="email"
                          placeholder="info@company.com"
                          readOnly={!creating}
                          className={!creating ? "h-9 cursor-not-allowed bg-muted/60 pr-9 text-muted-foreground" : "h-9"}
                          {...field}
                        />
                      </FormControl>
                      {!creating && <Lock className="absolute right-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />}
                    </div>
                    {!creating && <FormDescription className="text-phi-label">This is your sign-in email. Contact support to change it.</FormDescription>}
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="phoneNumber"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel className={label}>Phone</FormLabel>
                    <FormControl>
                      <Input className="num h-9" type="tel" inputMode="tel" placeholder="9876543210" autoComplete="tel" {...field} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </div>
          </FormSection>

          <FormSection title="Address" description="Your registered or head office address.">
            <div className="grid gap-phi-md sm:grid-cols-2">
              <FormField
                control={form.control}
                name="address"
                render={({ field }) => (
                  <FormItem className="sm:col-span-2">
                    <FormLabel className={label}>Street address</FormLabel>
                    <FormControl>
                      <Textarea rows={3} className="resize-none" placeholder="Building, street, area and PIN code" autoComplete="street-address" {...field} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="city"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel className={label}>City</FormLabel>
                    <FormControl>
                      <Input className="h-9" placeholder="Pune" autoComplete="address-level2" {...field} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="state"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel className={label}>State</FormLabel>
                    <FormControl>
                      <Input className="h-9" placeholder="Maharashtra" autoComplete="address-level1" {...field} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </div>
          </FormSection>
        </div>

        <HeaderActions
          error={saveError}
          status={uploading ? "Uploading logo…" : creating ? "Fill in your details to create the profile." : isDirty ? "You have unsaved changes." : "All changes saved."}
        >
          {isDirty && !creating && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-8"
              disabled={busy}
              onClick={() => {
                form.reset(toValues(profile.company));
                setSaveError(null);
              }}
            >
              Discard
            </Button>
          )}
          <Button type="submit" form="company-form" className="min-w-[110px]" disabled={busy || (!isDirty && !creating)}>
            {isSubmitting && <Loader2 className="mr-phi-2xs h-3.5 w-3.5 animate-spin" />}
            {creating ? "Create profile" : "Save changes"}
          </Button>
        </HeaderActions>
      </form>
    </Form>
  );
}
