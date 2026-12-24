"use client";
/* eslint-disable @next/next/no-img-element -- project photos can live on any host the app used */

import { useRef, useState } from "react";
import { ChevronLeft, ChevronRight, ImagePlus, Loader2, Star, Trash2 } from "lucide-react";
import { errorMessage, uploadPortalImage } from "@/lib/portal/api";
import { cn } from "@/lib/utils";

// Keep in step with app/api/portal/upload/route.ts
const ACCEPT = ["image/png", "image/jpeg", "image/webp"];
const MAX_BYTES = 10 * 1024 * 1024;
const MAX_IMAGES = 20;

/** Multi-photo uploader. The first photo is the cover. */
export function ImageGalleryUploader({
  value,
  onChange,
  onUploadingChange,
  subject = "project",
}: {
  value: string[];
  onChange: (urls: string[]) => void;
  onUploadingChange?: (uploading: boolean) => void;
  /** What the photos show, used in messages */
  subject?: "project" | "flat";
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  // Uploads finish out of order; keep the latest list in a ref so none are lost
  const latest = useRef(value);
  latest.current = value;

  const handleFiles = async (files: FileList | null) => {
    if (!files?.length) return;
    const problems: string[] = [];
    const room = MAX_IMAGES - latest.current.length;
    const chosen = Array.from(files).filter((f) => {
      if (!ACCEPT.includes(f.type)) problems.push(`${f.name}: use PNG, JPG or WebP`);
      else if (f.size > MAX_BYTES) problems.push(`${f.name}: larger than 10 MB`);
      else return true;
      return false;
    });
    if (chosen.length > room) problems.push(`Only ${MAX_IMAGES} photos are allowed per ${subject}.`);
    const toUpload = chosen.slice(0, Math.max(0, room));
    setErrors(problems);
    if (!toUpload.length) return;

    setPending((n) => n + toUpload.length);
    onUploadingChange?.(true);
    await Promise.all(
      toUpload.map(async (file) => {
        try {
          const url = await uploadPortalImage(file, "project");
          latest.current = [...latest.current, url];
          onChange(latest.current);
        } catch (e) {
          setErrors((prev) => [...prev, `${file.name}: ${errorMessage(e)}`]);
        } finally {
          setPending((n) => n - 1);
        }
      })
    );
    onUploadingChange?.(false);
    if (inputRef.current) inputRef.current.value = "";
  };

  const move = (from: number, to: number) => {
    const next = value.slice();
    const [item] = next.splice(from, 1);
    next.splice(to, 0, item);
    onChange(next);
  };

  return (
    <div className="space-y-phi-xs">
      <div className="grid grid-cols-2 gap-phi-xs sm:grid-cols-3 lg:grid-cols-4">
        {value.map((url, i) => (
          <figure key={url} className="group relative aspect-[1.618/1] overflow-hidden rounded-md border bg-fill">
            <img src={url} alt={`${subject === "flat" ? "Flat" : "Project"} photo ${i + 1}`} className="h-full w-full object-cover" />
            {i === 0 && (
              <span className="absolute left-2 top-2 rounded bg-black/70 px-phi-2xs py-phi-3xs text-phi-caption font-medium text-white">Cover</span>
            )}
            <div className="absolute inset-x-0 bottom-0 flex items-center justify-between gap-phi-3xs bg-gradient-to-t from-black/70 to-transparent p-phi-2xs opacity-100 transition sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100">
              <div className="flex gap-phi-3xs">
                <IconButton label="Move left" disabled={i === 0} onClick={() => move(i, i - 1)}>
                  <ChevronLeft className="h-4 w-4" />
                </IconButton>
                <IconButton label="Move right" disabled={i === value.length - 1} onClick={() => move(i, i + 1)}>
                  <ChevronRight className="h-4 w-4" />
                </IconButton>
                {i !== 0 && (
                  <IconButton label="Make cover photo" onClick={() => move(i, 0)}>
                    <Star className="h-4 w-4" />
                  </IconButton>
                )}
              </div>
              <IconButton label="Remove photo" onClick={() => onChange(value.filter((_, j) => j !== i))} danger>
                <Trash2 className="h-4 w-4" />
              </IconButton>
            </div>
          </figure>
        ))}

        {Array.from({ length: pending }, (_, i) => (
          <div key={`pending-${i}`} className="flex aspect-[1.618/1] items-center justify-center rounded-md border bg-fill">
            <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
          </div>
        ))}

        {value.length + pending < MAX_IMAGES && (
          <button
            type="button"
            onClick={() => inputRef.current?.click()}
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragging(false);
              handleFiles(e.dataTransfer.files);
            }}
            className={cn(
              "flex aspect-[1.618/1] flex-col items-center justify-center gap-phi-3xs rounded-md border border-dashed text-center text-phi-callout transition-colors",
              dragging ? "border-ring bg-brand-50" : "border-input text-muted-foreground hover:bg-muted/60"
            )}
          >
            <ImagePlus className="h-5 w-5 " />
            <span className="font-medium text-foreground">Add photos</span>
            <span className="px-phi-2xs text-phi-label">PNG, JPG or WebP · 10 MB max</span>
          </button>
        )}
      </div>
      <input
        ref={inputRef}
        type="file"
        multiple
        accept={ACCEPT.join(",")}
        className="hidden"
        onChange={(e) => handleFiles(e.target.files)}
      />
      {errors.length > 0 && (
        <ul className="space-y-phi-3xs text-phi-callout text-danger">
          {errors.map((e) => (
            <li key={e}>{e}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

function IconButton({
  label,
  onClick,
  disabled,
  danger,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  danger?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      disabled={disabled}
      className={cn(
        "flex h-7 w-7 items-center justify-center rounded-md bg-surface/90 text-label-secondary shadow-phi-sm transition hover:bg-white disabled:opacity-40",
        danger && "text-danger"
      )}
    >
      {children}
    </button>
  );
}
