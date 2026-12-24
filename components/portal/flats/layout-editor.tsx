"use client";

import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/portal/button";
import { SelectField, TextField, toNumber } from "@/components/portal/flats/parts";
import { UNIT_TYPES, formatPrice, parseLayouts, type FlatLayout, type Parsed, type UnitType } from "@/lib/utils/flats";

export interface LayoutRow {
  key: number;
  count: string;
  type: UnitType;
  area: string;
  carpetArea: string;
  price: string;
}

let nextKey = 0;
export const newRow = (): LayoutRow => ({ key: nextKey++, count: "1", type: "2BHK", area: "", carpetArea: "", price: "" });

export const readRows = (rows: LayoutRow[]): Parsed<FlatLayout[]> =>
  parseLayouts(rows.map((r) => ({ count: toNumber(r.count), type: r.type, area: toNumber(r.area), carpetArea: toNumber(r.carpetArea), price: toNumber(r.price) })));

/** The kinds of flat on a floor: how many, type, area and price of each. */
export function LayoutEditor({ rows, onChange, optional }: { rows: LayoutRow[]; onChange: (rows: LayoutRow[]) => void; optional?: boolean }) {
  const set = (key: number, patch: Partial<LayoutRow>) => onChange(rows.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  return (
    <div className="space-y-phi-xs">
      {rows.map((r) => {
        const price = toNumber(r.price);
        return (
          <div key={r.key} className="flex items-start gap-phi-xs rounded-md border p-phi-xs">
            <div className="grid flex-1 grid-cols-2 gap-phi-xs sm:grid-cols-5">
              <TextField label="Flats" numeric value={r.count} onChange={(v) => set(r.key, { count: v })} />
              <SelectField label="Type" value={r.type} options={UNIT_TYPES} onChange={(v) => set(r.key, { type: v as UnitType })} />
              <TextField label="Area (sq ft)" numeric value={r.area} onChange={(v) => set(r.key, { area: v })} placeholder="1050" />
              <TextField label="Carpet (sq ft)" numeric value={r.carpetArea} onChange={(v) => set(r.key, { carpetArea: v })} placeholder="Optional" />
              <TextField label="Price (₹)" numeric value={r.price} onChange={(v) => set(r.key, { price: v })} placeholder="Optional" hint={price ? formatPrice(price) : undefined} />
            </div>
            {(optional || rows.length > 1) && (
              <Button type="button" variant="ghost" size="icon" aria-label="Remove this kind of flat" onClick={() => onChange(rows.filter((x) => x.key !== r.key))}>
                <Trash2 className="h-4 w-4" />
              </Button>
            )}
          </div>
        );
      })}
      <Button type="button" variant="outline" onClick={() => onChange([...rows, newRow()])}>
        <Plus className="mr-phi-2xs h-3.5 w-3.5" /> {rows.length ? "Add another kind of flat" : "Add flats to these floors"}
      </Button>
    </div>
  );
}
