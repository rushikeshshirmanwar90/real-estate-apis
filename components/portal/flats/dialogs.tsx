"use client";

import { useId, useState } from "react";
import { ImageGalleryUploader } from "@/components/portal/projects/image-gallery-uploader";
import { LayoutEditor, newRow, readRows } from "@/components/portal/flats/layout-editor";
import { FormDialog, SelectField, TextField, toNumber } from "@/components/portal/flats/parts";
import { Notice } from "@/components/portal/ui";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { errorMessage } from "@/lib/portal/api";
import { addFlat, addFlats, addFloor, addFloors, linkCustomer, setUpFloors, updateFlats, updateFloor, type BuildingDetail } from "@/lib/portal/flats";
import {
  FACINGS,
  FLOOR_TYPES,
  MAX_FLATS_PER_FLOOR,
  MAX_UPPER_FLOORS,
  UNIT_STATUSES,
  UNIT_TYPES,
  defaultFloorName,
  defaultFloorType,
  formatPrice,
  hasBuyer,
  missingFloors,
  nextUnitNumbers,
  parseFloorChanges,
  parseUnitChanges,
  unitStatus,
  type Floor,
  type Unit,
  type UnitChanges,
  type UnitStatus,
} from "@/lib/utils/flats";

// Each dialog is mounted only while open, so its fields start fresh every time.

interface DialogProps {
  building: BuildingDetail;
  onClose: () => void;
  onSaved: (building: BuildingDetail, message: string) => void;
}

const useSave = ({ onClose, onSaved }: Pick<DialogProps, "onClose" | "onSaved">) => {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (action: () => Promise<BuildingDetail>, message: string) => {
    setBusy(true);
    setError(null);
    try {
      onSaved(await action(), message);
      onClose();
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };
  return { busy, error, setError, run };
};

const nextFloorNumber = (b: BuildingDetail) => (b.floors.length ? Math.max(...b.floors.map((f) => f.floorNumber)) + 1 : 0);

export function AddFloorsDialog({ building, onClose, onSaved }: DialogProps) {
  const highest = nextFloorNumber(building);
  const [from, setFrom] = useState(String(highest));
  const [to, setTo] = useState(String(highest));
  const [rows, setRows] = useState([newRow()]);
  const { busy, error, setError, run } = useSave({ onClose, onSaved });

  const a = toNumber(from);
  const b = toNumber(to);
  const valid = Number.isInteger(a) && Number.isInteger(b) && a! <= b!;
  const floors = valid ? b! - a! + 1 : 0;
  const perFloor = rows.reduce((n, r) => n + (toNumber(r.count) || 0), 0);

  const submit = () => {
    if (!valid) return setError("Enter the first and last floor number. The last can't be below the first.");
    const layouts = readRows(rows);
    if (!layouts.ok) return setError(layouts.error);
    run(() => addFloors(building._id, { from: a!, to: b!, layouts: layouts.data }), `${floors} floor${floors === 1 ? "" : "s"} added`);
  };

  return (
    <FormDialog
      open wide
      onClose={onClose}
      title="Add floors with flats"
      description="Every floor in the range gets the same flats. You can change any flat afterwards."
      submitLabel={floors ? `Add ${floors} floor${floors === 1 ? "" : "s"}${perFloor ? `, ${floors * perFloor} flats` : ""}` : "Add floors"}
      onSubmit={submit}
      busy={busy}
      error={error}
    >
      <div className="grid gap-phi-md sm:grid-cols-2">
        <TextField label="First floor" value={from} onChange={setFrom} hint={Number.isInteger(a) ? defaultFloorName(a!) : "0 is the ground floor, -1 is a basement"} autoFocus />
        <TextField label="Last floor" value={to} onChange={setTo} hint={Number.isInteger(b) ? defaultFloorName(b!) : undefined} />
      </div>
      <LayoutEditor rows={rows} onChange={setRows} optional />
      <p className="text-phi-label text-muted-foreground">Flats are numbered by floor: 001, 002 on the ground floor, 101, 102 on the 1st.</p>
    </FormDialog>
  );
}

export function AddFlatsDialog({ building, floor, onClose, onSaved }: DialogProps & { floor: Floor }) {
  const [rows, setRows] = useState([newRow()]);
  const [description, setDescription] = useState("");
  const { busy, error, setError, run } = useSave({ onClose, onSaved });
  const total = rows.reduce((sum, r) => sum + (toNumber(r.count) || 0), 0);
  const preview = Number.isInteger(total) && total > 0 && total <= MAX_FLATS_PER_FLOOR ? nextUnitNumbers(floor.floorNumber, floor.units.map((u) => u.unitNumber), total) : [];
  const submit = () => {
    const layouts = readRows(rows);
    if (!layouts.ok) return setError(layouts.error);
    const n = layouts.data.reduce((sum, l) => sum + l.count, 0);
    run(() => addFlats(building._id, floor._id, layouts.data.map((l) => ({ ...l, description }))), `${n} flat${n === 1 ? "" : "s"} added`);
  };
  return (
    <FormDialog open wide onClose={onClose} title={`Bulk add flats to ${floor.floorName || defaultFloorName(floor.floorNumber)}`} description="New flats get the next free numbers on this floor." submitLabel={preview.length ? `Add ${preview.length} flat${preview.length === 1 ? "" : "s"}` : "Add flats"} onSubmit={submit} busy={busy} error={error}>
      <LayoutEditor rows={rows} onChange={setRows} />
      <DescriptionField label="Description for all of them" value={description} onChange={setDescription} />
      {preview.length > 0 && (
        <p className="num text-phi-callout text-muted-foreground">
          Numbers: {preview.slice(0, 5).join(", ")}{preview.length > 5 ? ` … ${preview[preview.length - 1]}` : ""}
        </p>
      )}
    </FormDialog>
  );
}

/** Basement, ground and upper floors in one go, as in the Xsite app. */
export function SetUpFloorsDialog({ building, onClose, onSaved }: DialogProps) {
  const existing = building.floors.map((f) => f.floorNumber);
  const basementExists = existing.some((n) => n < 0);
  const groundExists = existing.includes(0);
  const [hasBasement, setBasement] = useState(building.hasBasement || basementExists);
  const [hasGroundFloor, setGround] = useState(building.hasGroundFloor || groundExists);
  const [upper, setUpper] = useState(String(Math.max(building.slabs, building.totalFloors)));
  const [description, setDescription] = useState(building.description);
  const { busy, error, setError, run } = useSave({ onClose, onSaved });

  const upperFloors = toNumber(upper) ?? 0;
  const valid = Number.isInteger(upperFloors) && upperFloors >= 0 && upperFloors <= MAX_UPPER_FLOORS;
  // The basement checkbox is locked once there is one, whatever its number
  const missing = valid ? missingFloors({ hasBasement: hasBasement && !basementExists, hasGroundFloor, upperFloors }, existing) : [];

  const submit = () => {
    if (!valid) return setError(`Upper floors must be a whole number, ${MAX_UPPER_FLOORS} at most.`);
    run(
      () => setUpFloors(building._id, { hasBasement: hasBasement && !basementExists, hasGroundFloor, upperFloors, description }),
      missing.length ? `${missing.length} floor${missing.length === 1 ? "" : "s"} added` : "Building details saved"
    );
  };
  const checkbox = (label: string, checked: boolean, onChange: (v: boolean) => void, exists: boolean) => (
    <label className="flex items-center gap-phi-2xs text-phi-callout">
      <input type="checkbox" className="h-4 w-4 accent-primary" checked={checked} disabled={exists} onChange={(e) => onChange(e.target.checked)} />
      {label}
      {exists && <span className="text-muted-foreground">(added)</span>}
    </label>
  );

  return (
    <FormDialog open onClose={onClose} title="Set up floors" description="Creates every floor of the building. Floors you already have stay as they are." submitLabel={missing.length ? `Create ${missing.length} floor${missing.length === 1 ? "" : "s"}` : "Save"} onSubmit={submit} busy={busy} error={error}>
      <div className="flex flex-wrap gap-x-phi-lg gap-y-phi-2xs">
        {checkbox("Basement", hasBasement, setBasement, basementExists)}
        {checkbox("Ground floor", hasGroundFloor, setGround, groundExists)}
      </div>
      <TextField label="Number of upper floors" numeric value={upper} onChange={setUpper} hint={building.slabs ? `Filled in from the ${building.slabs} slab${building.slabs === 1 ? "" : "s"} in this building` : "Floors above the ground floor"} />
      <DescriptionField value={description} onChange={setDescription} />
      <div className="space-y-phi-2xs">
        <p className="text-phi-callout font-medium">Floors to create</p>
        {missing.length ? (
          <ul className="max-h-40 divide-y divide-separator overflow-y-auto rounded-md border text-phi-callout">
            {missing.map((n) => (
              <li key={n} className="flex justify-between px-phi-xs py-phi-2xs">
                {defaultFloorName(n)} <span className="text-muted-foreground">{defaultFloorType(n)}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-phi-callout text-muted-foreground">No new floors.</p>
        )}
      </div>
    </FormDialog>
  );
}

function DescriptionField({ value, onChange, label = "Description" }: { value: string; onChange: (v: string) => void; label?: string }) {
  const id = useId();
  return (
    <div className="space-y-phi-2xs">
      <Label htmlFor={id} className="text-phi-callout font-medium">{label}</Label>
      <Textarea id={id} rows={3} maxLength={2000} className="resize-none" value={value} onChange={(e) => onChange(e.target.value)} />
    </div>
  );
}

/** One floor: a new one, or `floor` to change. */
export function FloorDialog({ building, floor, onClose, onSaved }: DialogProps & { floor?: Floor }) {
  const [number, setNumber] = useState(() => String(floor?.floorNumber ?? nextFloorNumber(building)));
  const n = toNumber(number);
  const validNumber = Number.isInteger(n);
  // The name and type follow the floor number until they're changed by hand
  const [name, setName] = useState<string | null>(floor ? floor.floorName || defaultFloorName(floor.floorNumber) : null);
  const [type, setType] = useState<string | null>(floor ? floor.floorType ?? defaultFloorType(floor.floorNumber) : null);
  const floorName = name ?? (validNumber ? defaultFloorName(n!) : "");
  const floorType = type ?? (validNumber ? defaultFloorType(n!) : "Residential");
  const [planned, setPlanned] = useState(floor?.totalUnits ? String(floor.totalUnits) : "");
  const [description, setDescription] = useState(floor?.description ?? "");
  const { busy, error, setError, run } = useSave({ onClose, onSaved });
  const hasFlats = !!floor?.units.length;

  const submit = () => {
    if (!validNumber) return setError("Enter the floor number. Use 0 for the ground floor and -1 for a basement.");
    const parsed = parseFloorChanges({ floorName, floorType, description, ...(!hasFlats && { totalUnits: toNumber(planned) ?? 0 }) });
    if (!parsed.ok) return setError(parsed.error);
    if (floor) run(() => updateFloor(building._id, floor._id, parsed.data), "Floor saved");
    else run(() => addFloor(building._id, { ...parsed.data, floorNumber: n! }), `${parsed.data.floorName} added`);
  };

  return (
    <FormDialog open onClose={onClose} title={floor ? "Edit floor" : "Add floor"} submitLabel={floor ? "Save changes" : "Add floor"} onSubmit={submit} busy={busy} error={error}>
      <div className="grid gap-phi-md sm:grid-cols-2">
        {!floor && <TextField label="Floor number" value={number} onChange={setNumber} hint="0 is the ground floor, -1 a basement" autoFocus />}
        <TextField label="Floor name" value={floorName} onChange={setName} maxLength={60} />
        <SelectField label="Floor type" value={floorType} options={FLOOR_TYPES} onChange={setType} />
        {!hasFlats && <TextField label="Planned flats" numeric value={planned} onChange={setPlanned} placeholder="Optional" hint="Replaced by the real count once you add flats" />}
      </div>
      <DescriptionField value={description} onChange={setDescription} />
    </FormDialog>
  );
}

/** Gives a buyer's login in the customer app access to their flat. */
export function LinkCustomerDialog({ building, unit, onClose, onSaved }: DialogProps & { unit: Unit }) {
  const [first, ...rest] = (unit.customerInfo?.name ?? "").trim().split(/\s+/);
  const [d, setD] = useState({
    firstName: first ?? "",
    lastName: rest.join(" "),
    phoneNumber: (unit.customerInfo?.phone ?? "").replace(/\D/g, "").slice(-10),
    email: unit.customerInfo?.email ?? "",
  });
  const { busy, error, setError, run } = useSave({ onClose, onSaved });
  const set = (key: keyof typeof d) => (v: string) => setD((x) => ({ ...x, [key]: v }));
  const submit = () => {
    const phoneNumber = d.phoneNumber.replace(/\D/g, "").slice(-10);
    if (!d.firstName.trim() || !d.lastName.trim()) return setError("Enter the buyer's first and last name.");
    if (phoneNumber.length !== 10) return setError("Enter a 10-digit mobile number.");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(d.email.trim())) return setError("Enter a valid email address.");
    run(
      () => linkCustomer({ buildingId: building._id, unitId: unit._id, firstName: d.firstName.trim(), lastName: d.lastName.trim(), phoneNumber, email: d.email.trim().toLowerCase() }),
      `Flat ${unit.unitNumber} linked to ${d.firstName.trim()}`
    );
  };
  return (
    <FormDialog open onClose={onClose} title={`Link customer to flat ${unit.unitNumber}`} description="The buyer signs in to the Xsite app with this email to follow their home. The flat is marked as sold." submitLabel="Link customer" onSubmit={submit} busy={busy} error={error}>
      <div className="grid gap-phi-md sm:grid-cols-2">
        <TextField label="First name" value={d.firstName} onChange={set("firstName")} autoFocus />
        <TextField label="Last name" value={d.lastName} onChange={set("lastName")} />
        <TextField label="Mobile number" value={d.phoneNumber} onChange={set("phoneNumber")} inputMode="tel" />
        <TextField label="Email" value={d.email} onChange={set("email")} inputMode="email" />
      </div>
    </FormDialog>
  );
}

const str = (n?: number | null) => (n == null ? "" : String(n));

/** One flat: a new one on `floor`, or `unit` to change. */
export function FlatDialog({ building, floor, unit, onClose, onSaved }: DialogProps & ({ floor: Floor; unit?: undefined } | { floor?: undefined; unit: Unit })) {
  const linked = !!unit?.customerInfo?.customerId;
  const [d, setD] = useState({
    unitNumber: unit ? unit.unitNumber : nextUnitNumbers(floor.floorNumber, floor.units.map((u) => u.unitNumber), 1)[0],
    type: (unit?.type ?? "1BHK") as string,
    status: (unit ? unitStatus(unit) : "Available") as string,
    area: str(unit?.area),
    carpetArea: str(unit?.carpetArea),
    price: str(unit?.price),
    facing: unit?.facing ?? "",
    bathrooms: str(unit?.bathrooms),
    balconies: str(unit?.balconies),
    parking: str(unit?.parking),
    description: unit?.description ?? "",
    images: unit?.images ?? [],
    name: unit?.customerInfo?.name ?? "",
    phone: unit?.customerInfo?.phone ?? "",
    email: unit?.customerInfo?.email ?? "",
  });
  const [uploading, setUploading] = useState(false);
  const { busy, error, setError, run } = useSave({ onClose, onSaved });
  const set = (key: keyof typeof d) => (value: string) => setD((x) => ({ ...x, [key]: value }));
  const price = toNumber(d.price);
  const available = d.status === "Available";

  const submit = () => {
    const parsed = parseUnitChanges({
      unitNumber: d.unitNumber,
      type: d.type,
      status: d.status,
      area: toNumber(d.area),
      carpetArea: toNumber(d.carpetArea),
      price,
      facing: d.facing,
      bathrooms: toNumber(d.bathrooms),
      balconies: toNumber(d.balconies),
      parking: toNumber(d.parking),
      description: d.description,
      images: d.images,
      ...(!linked && { buyer: available ? null : { name: d.name, phone: d.phone, email: d.email } }),
    });
    if (!parsed.ok) return setError(parsed.error);
    if (unit) run(() => updateFlats(building._id, [unit._id], parsed.data), `Flat ${parsed.data.unitNumber} saved`);
    else run(() => addFlat(building._id, floor._id, parsed.data), `Flat ${parsed.data.unitNumber} added`);
  };

  return (
    <FormDialog open wide onClose={onClose} title={unit ? `Flat ${unit.unitNumber}` : `Add flat to ${floor.floorName || defaultFloorName(floor.floorNumber)}`} submitLabel={unit ? "Save changes" : "Add flat"} onSubmit={submit} busy={busy} disabled={uploading} error={error}>
      <div className="grid grid-cols-2 gap-phi-md sm:grid-cols-3">
        <TextField label="Flat number" value={d.unitNumber} onChange={set("unitNumber")} maxLength={20} />
        <SelectField label="Type" value={d.type} options={UNIT_TYPES} onChange={set("type")} />
        <SelectField label="Status" value={d.status} options={linked ? ["Booked", "Sold"] : UNIT_STATUSES} onChange={set("status")} />
        <TextField label="Area (sq ft)" numeric value={d.area} onChange={set("area")} />
        <TextField label="Carpet area (sq ft)" numeric value={d.carpetArea} onChange={set("carpetArea")} />
        <TextField label="Price (₹)" numeric value={d.price} onChange={set("price")} hint={price ? formatPrice(price) : undefined} />
        <SelectField label="Facing" value={d.facing} options={FACINGS} empty="Not set" onChange={set("facing")} />
        <TextField label="Bathrooms" numeric value={d.bathrooms} onChange={set("bathrooms")} />
        <TextField label="Balconies" numeric value={d.balconies} onChange={set("balconies")} />
        <TextField label="Parking spaces" numeric value={d.parking} onChange={set("parking")} />
      </div>

      {linked ? (
        <Notice>
          Linked to the customer login of {d.name || d.email}. To change the buyer or free the flat, choose Unlink customer from its menu first.
        </Notice>
      ) : available ? (
        unit && hasBuyer(unit) && <Notice tone="warning">Saving as Available removes {unit.customerInfo?.name || "the buyer"} from this flat.</Notice>
      ) : (
        <div className="grid gap-phi-md sm:grid-cols-3">
          <TextField label="Buyer name" value={d.name} onChange={set("name")} />
          <TextField label="Buyer phone" value={d.phone} onChange={set("phone")} inputMode="tel" />
          <TextField label="Buyer email" value={d.email} onChange={set("email")} inputMode="email" />
        </div>
      )}

      <DescriptionField value={d.description} onChange={set("description")} />
      <div className="space-y-phi-2xs">
        <p className="text-phi-callout font-medium">Photos and floor plan</p>
        <ImageGalleryUploader subject="flat" value={d.images} onChange={(images) => setD((x) => ({ ...x, images }))} onUploadingChange={setUploading} />
      </div>
    </FormDialog>
  );
}

export function BulkEditDialog({ building, units, onClose, onSaved }: DialogProps & { units: Unit[] }) {
  const [price, setPrice] = useState("");
  const [status, setStatus] = useState("");
  const [facing, setFacing] = useState("");
  const { busy, error, setError, run } = useSave({ onClose, onSaved });
  const amount = toNumber(price);
  const submit = () => {
    const changes: UnitChanges = {
      ...(amount !== null && { price: amount }),
      ...(status && { status: status as UnitStatus }),
      ...(facing && { facing }),
    };
    const parsed = parseUnitChanges(changes);
    if (!parsed.ok) return setError(parsed.error);
    run(() => updateFlats(building._id, units.map((u) => u._id), parsed.data), `${units.length} flats updated`);
  };
  return (
    <FormDialog open onClose={onClose} title={`Change ${units.length} flats`} description="Only the fields you fill in are changed." submitLabel="Apply" onSubmit={submit} busy={busy} error={error}>
      <TextField label="Price (₹)" numeric value={price} onChange={setPrice} placeholder="No change" hint={amount ? formatPrice(amount) : undefined} />
      <SelectField label="Status" value={status} options={UNIT_STATUSES} empty="No change" onChange={setStatus} />
      <SelectField label="Facing" value={facing} options={FACINGS} empty="No change" onChange={setFacing} />
    </FormDialog>
  );
}
