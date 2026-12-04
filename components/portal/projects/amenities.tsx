"use client";

import { useState } from "react";
import {
  ArrowUpDown,
  Baby,
  Bath,
  BatteryCharging,
  Bed,
  Building,
  Camera,
  Car,
  Cctv,
  Coffee,
  Computer,
  Check,
  Droplets,
  Dumbbell,
  Flame,
  Home,
  Hotel,
  Key,
  Mail,
  Music,
  Phone,
  Plus,
  Settings,
  ShieldCheck,
  ShoppingBag,
  Sparkles,
  Sun,
  Trees,
  Trophy,
  Tv,
  User,
  Waves,
  Wifi,
  X,
  Zap,
  type LucideIcon,
} from "lucide-react";
import { Button } from "@/components/portal/button";
import { Input } from "@/components/ui/input";
import type { Amenity } from "@/lib/portal/projects";
import { cn } from "@/lib/utils";

// Amenities are stored as { icon: <lucide icon name>, name } (see AmenitiesSchema),
// the same convention the existing admin forms use.
export const AMENITY_PRESETS: Amenity[] = [
  { name: "Swimming pool", icon: "Waves" },
  { name: "Gym", icon: "Dumbbell" },
  { name: "Parking", icon: "Car" },
  { name: "Garden", icon: "Trees" },
  { name: "24×7 security", icon: "ShieldCheck" },
  { name: "CCTV", icon: "Cctv" },
  { name: "Lift", icon: "ArrowUpDown" },
  { name: "Power backup", icon: "Zap" },
  { name: "Kids play area", icon: "Baby" },
  { name: "Clubhouse", icon: "Building" },
  { name: "Sports area", icon: "Trophy" },
  { name: "Water supply", icon: "Droplets" },
  { name: "Solar power", icon: "Sun" },
  { name: "Gas pipeline", icon: "Flame" },
  { name: "Wi-Fi", icon: "Wifi" },
  { name: "EV charging", icon: "BatteryCharging" },
  { name: "Shopping", icon: "ShoppingBag" },
];

// The presets above plus the names the older AmenitiesSelector stored
const KNOWN: Record<string, LucideIcon> = {
  ArrowUpDown, Baby, BatteryCharging, Building, Car, Cctv, Droplets, Dumbbell, Flame,
  ShieldCheck, ShoppingBag, Sparkles, Sun, Trees, Trophy, Waves, Wifi, Zap,
  Bath, Bed, Camera, Coffee, Computer, Home, Hotel, Key, Mail, Music, Phone, Settings, Tv, User,
};

/** Resolves a stored icon name to a lucide icon, falling back to Sparkles. */
export function AmenityIcon({ icon, className }: { icon?: string; className?: string }) {
  const Icon = (icon && KNOWN[icon]) || Sparkles;
  return <Icon className={className} />;
}

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

export function AmenitiesPicker({ value, onChange }: { value: Amenity[]; onChange: (v: Amenity[]) => void }) {
  const [custom, setCustom] = useState("");
  const isOn = (name: string) => value.some((a) => same(a.name, name));
  const toggle = (a: Amenity) => onChange(isOn(a.name) ? value.filter((v) => !same(v.name, a.name)) : [...value, a]);

  const addCustom = () => {
    const name = custom.trim();
    if (!name || isOn(name)) return setCustom("");
    onChange([...value, { name, icon: "Sparkles" }]);
    setCustom("");
  };

  const extras = value.filter((a) => !AMENITY_PRESETS.some((p) => same(p.name, a.name)));

  return (
    <div className="space-y-phi-md">
      <div className="flex flex-wrap gap-phi-2xs">
        {[...AMENITY_PRESETS, ...extras].map((a) => {
          const on = isOn(a.name);
          return (
            <button
              key={a.name}
              type="button"
              onClick={() => toggle(a)}
              aria-pressed={on}
              className={cn(
                "inline-flex h-8 items-center gap-phi-2xs rounded-md border px-phi-xs text-phi-callout transition-colors",
                on
                  ? "border-ring bg-brand-50 font-medium text-brand-ink"
                  : "bg-surface text-label-secondary hover:bg-muted"
              )}
            >
              <AmenityIcon icon={a.icon} className="h-3.5 w-3.5" />
              {a.name}
              {on && (extras.includes(a) ? <X className="h-3.5 w-3.5" /> : <Check className="h-3.5 w-3.5" />)}
            </button>
          );
        })}
      </div>
      <div className="flex max-w-sm gap-phi-2xs">
        <Input
          value={custom}
          onChange={(e) => setCustom(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              addCustom();
            }
          }}
          placeholder="Add another amenity"
          className="h-8 text-phi-callout"
          maxLength={60}
        />
        <Button type="button" variant="outline" onClick={addCustom} disabled={!custom.trim()}>
          <Plus className="mr-phi-3xs h-3.5 w-3.5" /> Add
        </Button>
      </div>
    </div>
  );
}
