// Rules for floors and flats, shared by the owner portal's screens and its API
// (/api/portal/buildings/*). No database or browser code here, so both can use it.

export const UNIT_TYPES = ["1BHK", "2BHK", "3BHK", "4BHK", "5BHK", "Studio", "Shop", "Office", "Parking", "Storage", "Other"] as const;
export type UnitType = (typeof UNIT_TYPES)[number];

export const FACINGS = ["North", "North-East", "East", "South-East", "South", "South-West", "West", "North-West"] as const;

// "Sold" is stored as status "Booked" with sold: true, as the Xsite app does
export const UNIT_STATUSES = ["Available", "Reserved", "Booked", "Sold"] as const;
export type UnitStatus = (typeof UNIT_STATUSES)[number];

export const FLOOR_TYPES = ["Residential", "Commercial", "Mixed", "Parking", "Amenity"] as const;
export type FloorType = (typeof FLOOR_TYPES)[number];

export const MAX_UPPER_FLOORS = 200;
export const MAX_FLOORS_PER_REQUEST = 100;
export const MAX_FLATS_PER_FLOOR = 100;
export const MAX_FLATS_PER_REQUEST = 1000;
export const MAX_UNIT_IMAGES = 20;

export interface Buyer {
  customerId?: string | null;
  name?: string | null;
  phone?: string | null;
  email?: string | null;
}

export interface Unit {
  _id: string;
  unitNumber: string;
  type: UnitType;
  area: number;
  status: "Available" | "Booked" | "Reserved";
  sold?: boolean;
  price?: number | null;
  carpetArea?: number | null;
  facing?: string | null;
  bathrooms?: number | null;
  balconies?: number | null;
  parking?: number | null;
  description?: string;
  images?: string[];
  customerInfo?: Buyer | null;
  bookingDate?: string;
}

export interface Floor {
  _id: string;
  floorNumber: number;
  floorName?: string;
  floorType?: string;
  description?: string;
  /** The planned number of flats while the floor has none */
  totalUnits?: number;
  units: Unit[];
}

/** A group of identical flats to create on a floor, e.g. two 2BHKs of 1,050 sq ft. */
export interface FlatLayout {
  count: number;
  type: UnitType;
  area: number;
  carpetArea?: number | null;
  price?: number | null;
  description?: string;
}

export const unitStatus = (u: { status: string; sold?: boolean }): UnitStatus =>
  u.sold ? "Sold" : (u.status as UnitStatus);

export const hasBuyer = (u: { customerInfo?: Buyer | null }): boolean => {
  const c = u.customerInfo;
  return !!(c && (c.customerId || c.name || c.phone || c.email));
};

export const ordinal = (n: number): string => {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  return `${n}${["th", "st", "nd", "rd"][n % 10] ?? "th"}`;
};

export const defaultFloorName = (n: number): string =>
  n === 0 ? "Ground Floor" : n === -1 ? "Basement" : n < 0 ? `Basement ${-n}` : `${ordinal(n)} Floor`;

/** The type the Xsite app gives a floor when it sets up a building. */
export const defaultFloorType = (n: number): FloorType => (n < 0 ? "Parking" : n === 0 ? "Commercial" : "Residential");

const SLAB_WORDS = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"];

/** The number in a slab's name, read as the Xsite app does: "Slab 3", "3rd Slab", "Third Slab". 0 for Foundation, Terrace and others. */
export const slabNumber = (name: string): number => {
  const s = (name || "").toLowerCase().trim();
  if (s.includes("foundation") || s.includes("terrace")) return 0;
  const m = s.match(/slab\s*(?:no\.?\s*)?[-#]?\s*(\d+)|(\d+)\s*(?:st|nd|rd|th)?\s*slab/);
  if (m) return Number(m[1] || m[2]);
  return SLAB_WORDS.findIndex((w) => s.includes(`${w} slab`)) + 1;
};

/** Floors a building setup asks for that don't exist yet. */
export const missingFloors = (
  setup: { hasBasement: boolean; hasGroundFloor: boolean; upperFloors: number },
  existing: number[]
): number[] => {
  const wanted = [...(setup.hasBasement ? [-1] : []), ...(setup.hasGroundFloor ? [0] : []), ...Array.from({ length: setup.upperFloors }, (_, i) => i + 1)];
  return wanted.filter((n) => !existing.includes(n));
};

export const isBasement = (f: { floorNumber: number; floorName?: string }): boolean =>
  f.floorNumber < 0 || !!f.floorName?.toLowerCase().includes("basement");

/**
 * The next free flat numbers on a floor: 001, 002… on the ground floor, 301, 302…
 * on the third. Carries on after the highest number in use, so deleting a flat
 * never makes a number appear twice.
 */
export const nextUnitNumbers = (floorNumber: number, existing: string[], count: number): string[] => {
  const prefix = floorNumber > 0 ? String(floorNumber) : "";
  const width = floorNumber > 0 ? 2 : 3;
  const pattern = new RegExp(`^${prefix}(\\d{${width}})$`);
  let last = 0;
  for (const number of existing) {
    const m = pattern.exec(number.trim());
    if (m) last = Math.max(last, Number(m[1]));
  }
  return Array.from({ length: count }, (_, i) => `${prefix}${String(last + i + 1).padStart(width, "0")}`);
};

// ---------------------------------------------------------------------------
// Checking input
// ---------------------------------------------------------------------------

export type Parsed<T> = { ok: true; data: T } | { ok: false; error: string };
const fail = (error: string) => ({ ok: false as const, error });

const isBlank = (v: unknown) => v === null || v === undefined || v === "";

const numberIn = (v: unknown, max: number, whole = false): number | null => {
  if (typeof v !== "number" && typeof v !== "string") return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > max || (whole && !Number.isInteger(n))) return null;
  return n;
};

const MAX_AREA = 1_000_000;
const MAX_PRICE = 100_000_000_000;

const isHttpsUrl = (v: unknown): v is string => {
  try {
    return typeof v === "string" && new URL(v).protocol === "https:";
  } catch {
    return false;
  }
};

export interface UnitChanges {
  unitNumber?: string;
  type?: UnitType;
  area?: number;
  status?: UnitStatus;
  price?: number | null;
  carpetArea?: number | null;
  facing?: string | null;
  bathrooms?: number | null;
  balconies?: number | null;
  parking?: number | null;
  description?: string;
  images?: string[];
  /** null removes the buyer */
  buyer?: { name: string; phone: string; email: string } | null;
}

/** Checks the fields that were sent; fields left out are not touched. null clears an optional one. */
export const parseUnitChanges = (body: any): Parsed<UnitChanges> => {
  if (!body || typeof body !== "object" || Array.isArray(body)) return fail("Nothing to change");
  const out: UnitChanges = {};

  if (body.unitNumber !== undefined) {
    const n = typeof body.unitNumber === "string" ? body.unitNumber.trim() : "";
    if (!n) return fail("Flat number is required");
    if (n.length > 20) return fail("Flat number must be at most 20 characters");
    out.unitNumber = n;
  }
  if (body.type !== undefined) {
    if (!UNIT_TYPES.includes(body.type)) return fail("Choose a valid flat type");
    out.type = body.type;
  }
  if (body.area !== undefined) {
    const n = numberIn(body.area, MAX_AREA);
    if (!n) return fail("Area must be more than 0");
    out.area = n;
  }
  if (body.status !== undefined) {
    if (!UNIT_STATUSES.includes(body.status)) return fail("Choose a valid status");
    out.status = body.status;
  }

  const optional = [
    ["price", "Price", MAX_PRICE, false],
    ["carpetArea", "Carpet area", MAX_AREA, false],
    ["bathrooms", "Bathrooms", 50, true],
    ["balconies", "Balconies", 50, true],
    ["parking", "Parking spaces", 50, true],
  ] as const;
  for (const [key, label, max, whole] of optional) {
    if (body[key] === undefined) continue;
    if (isBlank(body[key])) {
      out[key] = null;
      continue;
    }
    const n = numberIn(body[key], max, whole);
    if (n === null) return fail(`${label} must be a ${whole ? "whole " : ""}number, 0 or more`);
    out[key] = n;
  }

  if (body.facing !== undefined) {
    if (!isBlank(body.facing) && !FACINGS.includes(body.facing)) return fail("Choose a valid facing");
    out.facing = isBlank(body.facing) ? null : body.facing;
  }
  if (body.description !== undefined) {
    if (typeof body.description !== "string" || body.description.length > 2000)
      return fail("Description must be at most 2000 characters");
    out.description = body.description.trim();
  }
  if (body.images !== undefined) {
    if (!Array.isArray(body.images) || body.images.length > MAX_UNIT_IMAGES || !body.images.every(isHttpsUrl))
      return fail(`Photos must be uploaded images, ${MAX_UNIT_IMAGES} at most`);
    out.images = body.images;
  }
  if (body.buyer !== undefined) {
    const text = (v: unknown) => (typeof v === "string" ? v.trim().slice(0, 200) : "");
    const buyer = { name: text(body.buyer?.name), phone: text(body.buyer?.phone), email: text(body.buyer?.email) };
    if (buyer.phone) {
      const digits = buyer.phone.replace(/\D/g, "");
      if (digits.length < 7 || digits.length > 15) return fail("Enter a valid phone number for the buyer");
    }
    if (buyer.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(buyer.email)) return fail("Enter a valid email for the buyer");
    out.buyer = buyer.name || buyer.phone || buyer.email ? buyer : null;
  }

  return Object.keys(out).length ? { ok: true, data: out } : fail("Nothing to change");
};

export interface FloorChanges {
  floorName?: string;
  floorType?: FloorType;
  description?: string;
  totalUnits?: number;
}

export const parseFloorChanges = (body: any): Parsed<FloorChanges> => {
  const out: FloorChanges = {};
  if (body?.floorName !== undefined) {
    const name = typeof body.floorName === "string" ? body.floorName.trim() : "";
    if (!name || name.length > 60) return fail("Floor name must be 1 to 60 characters");
    out.floorName = name;
  }
  if (body?.floorType !== undefined) {
    if (!FLOOR_TYPES.includes(body.floorType)) return fail("Choose a valid floor type");
    out.floorType = body.floorType;
  }
  if (body?.description !== undefined) {
    if (typeof body.description !== "string" || body.description.length > 2000) return fail("Description must be at most 2000 characters");
    out.description = body.description.trim();
  }
  if (body?.totalUnits !== undefined) {
    const n = numberIn(body.totalUnits, MAX_FLATS_PER_FLOOR, true);
    if (n === null) return fail(`Planned flats must be a whole number, ${MAX_FLATS_PER_FLOOR} at most`);
    out.totalUnits = n;
  }
  return Object.keys(out).length ? { ok: true, data: out } : fail("Nothing to change");
};

export const parseLayouts = (input: unknown): Parsed<FlatLayout[]> => {
  if (!Array.isArray(input)) return fail("Add at least one kind of flat");
  const layouts: FlatLayout[] = [];
  for (const row of input) {
    const count = numberIn(row?.count, MAX_FLATS_PER_FLOOR, true);
    if (!count) return fail(`Number of flats must be between 1 and ${MAX_FLATS_PER_FLOOR}`);
    if (!row.type || row.area === undefined) return fail("Each kind of flat needs a type and an area");
    const parsed = parseUnitChanges({ type: row.type, area: row.area, carpetArea: row.carpetArea ?? null, price: row.price ?? null, description: row.description ?? "" });
    if (!parsed.ok) return parsed;
    const { type, area, carpetArea, price, description } = parsed.data;
    layouts.push({ count, type: type!, area: area!, carpetArea, price, description });
  }
  if (layouts.reduce((n, l) => n + l.count, 0) > MAX_FLATS_PER_FLOOR)
    return fail(`A floor can have at most ${MAX_FLATS_PER_FLOOR} flats`);
  return { ok: true, data: layouts };
};

/** New flats for one floor, numbered after the ones already there. */
export const unitsFromLayouts = (floorNumber: number, existing: string[], layouts: FlatLayout[]) => {
  const numbers = nextUnitNumbers(floorNumber, existing, layouts.reduce((n, l) => n + l.count, 0));
  return layouts
    .flatMap((l) => Array.from({ length: l.count }, () => l))
    .map((l, i) => ({
      unitNumber: numbers[i],
      type: l.type,
      area: l.area,
      ...(l.carpetArea != null && { carpetArea: l.carpetArea }),
      ...(l.price != null && { price: l.price }),
      description: l.description ?? "",
      status: "Available" as const,
      sold: false,
      images: [] as string[],
    }));
};

// ---------------------------------------------------------------------------
// WhatsApp message
// ---------------------------------------------------------------------------

/** WhatsApp cuts photo captions at 1,024 characters; plain messages can be longer. */
export const MAX_CAPTION = 1024;
export const MAX_MESSAGE = 4000;
export const MAX_RECIPIENTS = 500;

export const formatPrice = (n: number): string => {
  const short = (v: number) => String(Number(v.toFixed(2)));
  if (n >= 1e7) return `₹${short(n / 1e7)} Cr`;
  if (n >= 1e5) return `₹${short(n / 1e5)} L`;
  return `₹${Math.round(n).toLocaleString("en-IN")}`;
};

const sqft = (n: number) => `${n.toLocaleString("en-IN")} sq ft`;
const NOT_FLATS = ["Shop", "Office", "Parking", "Storage", "Other"];
const unitTitle = (u: Pick<Unit, "type" | "unitNumber">) =>
  `${NOT_FLATS.includes(u.type) ? (u.type === "Other" ? "Unit" : u.type) : "Flat"} ${u.unitNumber}`;

/** The suggested message for one or more flats. Never includes buyer details. */
export const flatMessage = (
  project: { name: string; area?: string; city?: string },
  building: { name: string },
  picked: { floor: Pick<Floor, "floorNumber" | "floorName">; unit: Unit }[]
): string => {
  const place = [project.area, project.city].filter(Boolean).join(", ");
  const lines = ["Hi {{name}},", ""];

  if (picked.length === 1) {
    const { floor, unit: u } = picked[0];
    const count = (n: number | null | undefined, one: string, many: string) => (n ? `${n} ${n === 1 ? one : many}` : "");
    const rooms = [count(u.bathrooms, "bathroom", "bathrooms"), count(u.balconies, "balcony", "balconies"), count(u.parking, "parking space", "parking spaces")];
    lines.push(
      `*${unitTitle(u)}, ${building.name}*`,
      [project.name, place].filter(Boolean).join(", "),
      "",
      `${NOT_FLATS.includes(u.type) ? "" : `${u.type}, `}${sqft(u.area)}${u.carpetArea ? ` (carpet ${sqft(u.carpetArea)})` : ""}`,
      [floor.floorName || defaultFloorName(floor.floorNumber), u.facing && `${u.facing} facing`].filter(Boolean).join(", ")
    );
    if (rooms.some(Boolean)) lines.push(rooms.filter(Boolean).join(", "));
    if (u.price) lines.push(`Price: ${formatPrice(u.price)}`);
    if (u.description) lines.push("", u.description);
  } else {
    lines.push(`*${building.name}, ${project.name}*`);
    if (place) lines.push(place);
    lines.push("");
    for (const { unit: u } of picked)
      lines.push(`• ${[unitTitle(u), NOT_FLATS.includes(u.type) ? "" : u.type, sqft(u.area), u.price ? formatPrice(u.price) : ""].filter(Boolean).join(", ")}`);
  }
  lines.push("", "Reply to this message to know more or book a visit. Reply STOP to stop messages.");
  return lines.join("\n");
};
