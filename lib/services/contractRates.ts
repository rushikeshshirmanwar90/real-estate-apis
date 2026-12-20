// Contract works, rates and work bills: the calculations (payments plan, Step 16).
// Money is whole paise. A quantity has up to 2 decimals. The server works out every amount;
// an amount sent by the app is used only for a `fixed` work.

export const WORK_UNITS = ["sqft", "rft", "cft", "point", "nos", "fixed"] as const;
export type WorkUnit = (typeof WORK_UNITS)[number];

export class ContractRateError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
    this.name = "ContractRateError";
  }
}

/** A quantity with up to 2 decimals, above 0 */
export function qtyOf(value: unknown, what = "The quantity"): number {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isFinite(n)) throw new ContractRateError(`${what} must be a number.`);
  const hundredths = Math.round(n * 100);
  if (Math.abs(hundredths - n * 100) > 1e-6) throw new ContractRateError(`${what} can have 2 decimals at most.`);
  if (hundredths <= 0) throw new ContractRateError(`${what} must be above 0.`);
  return hundredths / 100;
}

export const round2 = (n: number): number => Math.round(n * 100) / 100;

/** paise = rate (paise for one unit) × qty, rounded to a whole paisa */
export function amountOf(unit: string, rate: number, qty: number): number {
  if (unit === "fixed") throw new ContractRateError("A fixed work has no rate.");
  return Math.round((rate * Math.round(qty * 100)) / 100);
}

const wholePaise = (v: unknown, what: string, min = 1): number => {
  if (typeof v !== "number" || !Number.isInteger(v) || v < min) {
    throw new ContractRateError(`The ${what} must be a whole number of paise${min > 0 ? ", above 0" : ""}.`);
  }
  return v;
};

export interface WorkInput {
  name?: unknown;
  unit?: unknown;
  rate?: unknown;
  qty?: unknown;
  amount?: unknown;
}
export interface WorkItemData {
  name: string;
  unit: WorkUnit;
  /** paise for one unit; 0 for a fixed work */
  rate: number;
  qty: number;
  /** paise */
  amount: number;
}

const nameKey = (name: string) => name.trim().replace(/\s+/g, " ").toLowerCase();

/** One work from what the app sent; the amount is always worked out here (a fixed work takes the amount typed) */
export function buildWorkItem(input: WorkInput): WorkItemData {
  const name = typeof input.name === "string" ? input.name.trim().replace(/\s+/g, " ") : "";
  if (!name) throw new ContractRateError("Each work needs a name.");
  if (name.length > 100) throw new ContractRateError("A work name can have 100 letters at most.");
  const unit = input.unit as WorkUnit;
  if (!WORK_UNITS.includes(unit)) throw new ContractRateError(`The unit of "${name}" must be one of ${WORK_UNITS.join(", ")}.`);
  if (unit === "fixed") {
    return { name, unit, rate: 0, qty: 1, amount: wholePaise(input.amount, `amount of "${name}"`) };
  }
  const rate = wholePaise(input.rate, `rate of "${name}"`);
  const qty = qtyOf(input.qty, `The planned quantity of "${name}"`);
  return { name, unit, rate, qty, amount: amountOf(unit, rate, qty) };
}

export function buildWorkItems(inputs: WorkInput[]): WorkItemData[] {
  if (!Array.isArray(inputs) || inputs.length === 0) throw new ContractRateError("Add at least one work.");
  const items = inputs.map(buildWorkItem);
  const seen = new Set<string>();
  for (const i of items) {
    const key = nameKey(i.name);
    if (seen.has(key)) throw new ContractRateError(`"${i.name}" is in the list twice.`);
    seen.add(key);
  }
  return items;
}

export const contractTotal = (items: Array<{ amount: number; isActive?: boolean }>): number =>
  items.reduce((sum, i) => sum + (i.isActive === false ? 0 : i.amount), 0);

/** Security money held back from an approved total: percent (0 to 100), rounded to a whole paisa */
export function retentionOf(total: number, percent: number | undefined | null): number {
  const p = Number(percent ?? 0);
  if (!Number.isFinite(p) || p < 0 || p > 100) throw new ContractRateError("Security money must be between 0 and 100 percent.");
  return Math.round((total * p) / 100);
}

export interface WorkItemRef extends WorkItemData {
  _id: unknown;
}
export interface BillLineInput {
  workItemId: unknown;
  qty?: unknown;
  /** paise: the money for this work. With a rate, the quantity is worked out from it */
  amount?: unknown;
}
export interface BillLine {
  workItemId: unknown;
  name: string;
  unit: WorkUnit;
  qty: number;
  /** paise, copied from the contract when the bill is made */
  rate: number;
  amount: number;
}

/** The lines of a work bill: the rate comes from the contract, never from the app */
export function workBillLines(works: WorkItemRef[], lines: BillLineInput[]): BillLine[] {
  if (!Array.isArray(lines) || lines.length === 0) throw new ContractRateError("Add the work done.");
  const seen = new Set<string>();
  return lines.map((line) => {
    const id = String(line.workItemId);
    const work = works.find((w) => String(w._id) === id);
    if (!work) throw new ContractRateError("This work is not in this contract.");
    if (seen.has(id)) throw new ContractRateError(`"${work.name}" is in the bill twice.`);
    seen.add(id);
    if (work.unit === "fixed") {
      const amount = wholePaise(line.amount, `amount for "${work.name}"`);
      return { workItemId: work._id, name: work.name, unit: work.unit, qty: 1, rate: 0, amount };
    }
    // Entered as money: that amount is what is billed, and the quantity is amount ÷ rate (for the plan and progress)
    if (line.amount !== undefined && line.amount !== null) {
      const amount = wholePaise(line.amount, `amount for "${work.name}"`);
      return { workItemId: work._id, name: work.name, unit: work.unit, qty: qtyForAmount(work, amount), rate: work.rate, amount };
    }
    const qty = qtyOf(line.qty, `The quantity of "${work.name}"`);
    return { workItemId: work._id, name: work.name, unit: work.unit, qty, rate: work.rate, amount: amountOf(work.unit, work.rate, qty) };
  });
}

/** The quantity an amount stands for at a rate, to 2 decimals */
export function qtyForAmount(work: { name: string; rate: number }, amount: number): number {
  const qty = work.rate > 0 ? Math.round((amount / work.rate) * 100) / 100 : 0;
  if (!(qty > 0)) throw new ContractRateError(`The amount for "${work.name}" is too small for its rate.`);
  return qty;
}
