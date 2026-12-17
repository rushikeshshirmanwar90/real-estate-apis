// One material's purchases, by vendor (payments plan, Step 6): what was bought
// from each vendor, what it cost, what is paid and what is due.
//
// For now the purchases come from the MaterialActivity log ("imported"), which
// keeps each purchase after the stock is used. Step 10 changes the source to
// Bill; the answer keeps its shape. Paid amounts come from the stock batches.
// Amounts in the answer are whole paise; the stored rupees are converted here.
import { billOf, isMovedIn, MONEY_SLACK, vendorKey, type StockBatch } from "@/lib/services/materialStock";

export const NOT_RECORDED = "Vendor not recorded";

export interface MaterialKey {
  name?: string;
  unit?: string;
  specs?: Record<string, unknown> | null;
}

/** One material line of an "imported" activity, with the activity's date */
export interface LogPurchase extends MaterialKey {
  date?: string;
  billingDate?: string | Date | null;
  contractor_name?: string;
  qnt?: number;
  perUnitCost?: number;
  totalCost?: number;
  billImages?: { url?: string }[] | null;
}

export type PurchasesView = "full" | "names";

const toPaise = (rupees: unknown): number => Math.round((Number(rupees) || 0) * 100);
/** Paise count of one paisa: amounts closer than this are equal */
const SLACK_PAISE = Math.round(MONEY_SLACK * 100);

const norm = (v: unknown) => String(v ?? "").trim().toLowerCase();
const specsKey = (specs: unknown): string => {
  const o = specs && typeof specs === "object" ? (specs as Record<string, unknown>) : {};
  return JSON.stringify(Object.keys(o).sort().map((k) => [norm(k), norm(o[k])]));
};
/** Same material: name and unit without capitals or extra spaces, same specs */
export const sameMaterial = (a: MaterialKey, b: MaterialKey): boolean =>
  norm(a.name) === norm(b.name) && norm(a.unit) === norm(b.unit) && specsKey(a.specs) === specsKey(b.specs);

const ymd = (value: unknown): string | null => {
  if (!value) return null;
  const d = new Date(value as string);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
};

type Purchase = { date: string | null; qty: number; rate: number; amount: number; photos: string[]; recorded?: false };
interface Row {
  key: string;
  name: string;
  notRecorded: boolean;
  qty: number;
  amount: number;
  /** null when it isn't known */
  paid: number | null;
  purchases: Purchase[];
  batchIds: string[];
}

const rowOf = (key: string, name: string): Row => ({ key, name, notRecorded: !key, qty: 0, amount: 0, paid: 0, purchases: [], batchIds: [] });
const addKnown = (a: number | null, b: number | null) => (a === null || b === null ? null : a + b);

export interface PurchasesInput {
  material: MaterialKey;
  /** The project's stock batches (MaterialAvailable) */
  batches: (StockBatch & MaterialKey)[];
  /** Material lines of the project's "imported" activities */
  log: LogPurchase[];
  view: PurchasesView;
  /** Open promise date by batch id */
  promises?: Map<string, string | Date>;
}

export function buildMaterialPurchases(input: PurchasesInput) {
  const { material, view } = input;
  // Stock moved in from another site was not bought here: nothing is owed for it
  const batches = input.batches.filter((b) => sameMaterial(b, material) && !isMovedIn(b));
  const log = input.log.filter((l) => sameMaterial(l, material));

  const rows = new Map<string, Row>();
  const rowFor = (name: unknown): Row => {
    const key = vendorKey(name);
    let row = rows.get(key);
    if (!row) rows.set(key, (row = rowOf(key, key ? String(name).trim().replace(/\s+/g, " ") : NOT_RECORDED)));
    return row;
  };

  // What the log says was bought
  for (const l of log) {
    const row = rowFor(l.contractor_name);
    const qty = Number(l.qnt) || 0;
    const amount = l.totalCost !== undefined && l.totalCost !== null ? toPaise(l.totalCost) : toPaise(qty * (Number(l.perUnitCost) || 0));
    row.qty += qty;
    row.amount += amount;
    row.purchases.push({
      date: ymd(l.billingDate) ?? ymd(l.date),
      qty,
      rate: qty > 0 ? Math.round(amount / qty) : toPaise(l.perUnitCost),
      amount,
      photos: (l.billImages || []).map((i) => i?.url || "").filter(Boolean),
    });
  }

  // What the stock says: the vendor's bill, and what is paid on it
  const stock = new Map<string, { bill: number; tracked: number; paid: number; qty: number; ids: string[] }>();
  for (const b of batches) {
    const key = vendorKey(b.contractor_name);
    const s = stock.get(key) ?? { bill: 0, tracked: 0, paid: 0, qty: 0, ids: [] };
    const bill = toPaise(billOf(b));
    const rate = Number(b.perUnitCost) || 0;
    s.bill += bill;
    s.qty += rate > 0 ? billOf(b) / rate : Number(b.qnt) || 0;
    if (b.paymentStatus !== undefined && b.paymentStatus !== null) {
      s.tracked += bill;
      s.paid += toPaise(b.amountPaid);
    }
    if (b._id) s.ids.push(String(b._id));
    stock.set(key, s);
    rowFor(b.contractor_name); // a vendor only in stock still gets a row (as the difference below)
  }

  // Put stock and log side by side. Stock the log doesn't show is not hidden:
  // it goes to the "Vendor not recorded" row, with the money paid above the
  // log's amount.
  const unrecorded = rows.get("") ?? rowOf("", NOT_RECORDED);
  let unrecordedUsed = rows.has("");
  for (const row of [...rows.values()]) {
    const s = stock.get(row.key);
    row.batchIds = s?.ids ?? [];
    const allTracked = !!s && s.tracked >= s.bill - SLACK_PAISE;
    const covered = !!s && s.bill >= row.amount - SLACK_PAISE;
    // the log shows more than the stock (a delete, or used-up stock removed at 0): unknown
    const paid = s && allTracked && covered ? s.paid : null;
    const extra = s ? Math.max(0, s.bill - row.amount) : 0;
    if (row.key) {
      row.paid = paid === null ? null : Math.min(paid, row.amount);
      if (extra > SLACK_PAISE) {
        unrecordedUsed = true;
        unrecorded.qty += Math.max(0, s!.qty - row.qty);
        unrecorded.amount += extra;
        unrecorded.paid = addKnown(unrecorded.paid, paid === null ? null : Math.max(0, paid - row.amount));
        unrecorded.purchases.push({ date: null, qty: Math.max(0, s!.qty - row.qty), rate: 0, amount: extra, photos: [], recorded: false });
        unrecorded.batchIds.push(...row.batchIds);
      }
    } else {
      row.paid = paid;
      if (extra > SLACK_PAISE) {
        const diffQty = Math.max(0, s!.qty - row.qty);
        row.qty += diffQty;
        row.amount += extra;
        row.purchases.push({ date: null, qty: diffQty, rate: 0, amount: extra, photos: [], recorded: false });
      }
    }
  }
  if (unrecordedUsed) rows.set("", unrecorded);

  const vendors = [...rows.values()].filter((r) => r.qty > 0 || r.amount > 0);
  vendors.sort((a, b) => Number(a.notRecorded) - Number(b.notRecorded) || (view === "full" ? b.amount - a.amount : b.qty - a.qty) || a.name.localeCompare(b.name));

  const dated = (p: Purchase[]) => p.map((x) => x.date).filter((d): d is string => !!d).sort();
  const qtyOf = (n: number) => Math.round(n * 1000) / 1000;

  if (view === "names") {
    return {
      amountsHidden: true,
      totals: { vendors: vendors.length, qty: qtyOf(vendors.reduce((n, v) => n + v.qty, 0)) },
      vendors: vendors.map((v) => ({
        name: v.name,
        qty: qtyOf(v.qty),
        lastBoughtAt: dated(v.purchases).at(-1) ?? null,
        purchases: [...v.purchases].sort(byDateDesc).map((p) => ({ date: p.date, qty: qtyOf(p.qty) })),
      })),
    };
  }

  const out = vendors.map((v) => {
    const due = v.paid === null ? null : Math.max(0, v.amount - v.paid);
    const days = v.batchIds.map((id) => input.promises?.get(id)).filter(Boolean).map((d) => ymd(d)).filter((d): d is string => !!d).sort();
    return {
      name: v.name,
      ...(v.notRecorded ? { notRecorded: true } : {}),
      qty: qtyOf(v.qty),
      avgRate: v.qty > 0 ? Math.round(v.amount / v.qty) : 0,
      amount: v.amount,
      paid: v.paid,
      due,
      lastBoughtAt: dated(v.purchases).at(-1) ?? null,
      payBy: due && due > 0 ? days[0] ?? null : null,
      // where a payment to this vendor goes; none for the row that can't be tied to one vendor
      batchIds: v.notRecorded ? [] : v.batchIds,
      purchases: [...v.purchases].sort(byDateDesc).map(({ date, qty, rate, amount, photos, recorded }) => ({
        date,
        qty: qtyOf(qty),
        rate,
        amount,
        photos,
        ...(recorded === false ? { recorded: false } : {}),
      })),
    };
  });
  const sum = (pick: (v: (typeof out)[number]) => number | null) =>
    out.reduce<number | null>((n, v) => (n === null ? null : pick(v) === null ? null : n + (pick(v) as number)), 0);
  return {
    amountsHidden: false,
    totals: { vendors: out.length, qty: qtyOf(out.reduce((n, v) => n + v.qty, 0)), amount: sum((v) => v.amount), paid: sum((v) => v.paid), due: sum((v) => v.due) },
    vendors: out,
  };
}

const byDateDesc = (a: { date: string | null }, b: { date: string | null }) => (b.date ?? "").localeCompare(a.date ?? "");
