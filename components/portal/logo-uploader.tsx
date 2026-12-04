"use client";

import { useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/portal/button";
import { CompanyLogo } from "@/components/portal/company-logo";
import { errorMessage, uploadCompanyLogo } from "@/lib/portal/api";
import { cn } from "@/lib/utils";

// Keep in step with app/api/portal/upload/route.ts
const ACCEPT = ["image/png", "image/jpeg", "image/webp"];
const MAX_BYTES = 5 * 1024 * 1024;

/** Uploads a logo straight away and reports its URL; saving it is up to the form. */
export function LogoUploader({
  value,
  companyName,
  onChange,
  onUploadingChange,
  disabled,
}: {
  value: string;
  companyName?: string;
  onChange: (url: string) => void;
  onUploadingChange?: (uploading: boolean) => void;
  disabled?: boolean;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleFile = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    if (!ACCEPT.includes(file.type)) return setError("Choose a PNG, JPG or WebP image.");
    if (file.size > MAX_BYTES) return setError("That image is over 5 MB. Choose a smaller file.");
    setUploading(true);
    onUploadingChange?.(true);
    try {
      onChange(await uploadCompanyLogo(file));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setUploading(false);
      onUploadingChange?.(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  };

  const busy = uploading || disabled;

  return (
    <div
      onDragOver={(e) => {
        e.preventDefault();
        if (!busy) setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        if (!busy) handleFile(e.dataTransfer.files?.[0]);
      }}
      className={cn("rounded-phi-card transition-colors", dragging && "bg-brand-50 outline-dashed outline-2 outline-offset-4 outline-ring")}
    >
      <div className="flex items-center gap-phi-md">
        <div className="relative">
          <CompanyLogo src={value} name={companyName} size="lg" />
          {uploading && (
            <div className="absolute inset-0 flex items-center justify-center rounded-xl bg-surface/80">
              <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
            </div>
          )}
        </div>
        <div className="space-y-phi-2xs">
          <div className="flex flex-wrap gap-phi-2xs">
            <Button type="button" variant="outline" disabled={busy} onClick={() => inputRef.current?.click()}>
              {value ? "Replace" : "Upload logo"}
            </Button>
            {value && (
              <Button type="button" variant="ghost" className="text-muted-foreground" disabled={busy} onClick={() => onChange("")}>
                Remove
              </Button>
            )}
          </div>
          <p className="text-phi-label text-muted-foreground">PNG, JPG or WebP up to 5 MB. Square, at least 400×400 px. You can also drop a file here.</p>
        </div>
      </div>
      {error && <p className="mt-phi-xs text-phi-callout text-danger">{error}</p>}
      <input ref={inputRef} type="file" accept={ACCEPT.join(",")} className="hidden" onChange={(e) => handleFile(e.target.files?.[0])} />
    </div>
  );
}
