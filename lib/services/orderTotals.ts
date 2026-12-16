import type { IOrderTotals } from "@/lib/models/Xsite/MaterialOrder";

// Order money (Xsite-Vendor-Plan.md step 15, used when placing orders in step 17).
// All amounts are whole paise. Prices always come from the vendor's product, never
// from the app.
//
// A vendor's price is either before GST (GST added on top) or includes GST. For an
// inclusive price, each line's total is what the vendor shows (qty × price) and the
// GST inside it is taken out, so the builder pays exactly the shown price; only the
// stored per-unit price is rounded.

export interface PricedLine {
  qty: number;
  price: { amount: number; gstRate: number; inclGst: boolean };
}

export interface LineMoney {
  /** paise per unit, before GST */
  priceAtOrder: number;
  gstRate: number;
  /** paise, before GST */
  lineSubtotal: number;
  lineGst: number;
}

export function lineMoney({ qty, price }: PricedLine): LineMoney {
  const rate = price.gstRate;
  if (price.inclGst) {
    const lineTotal = Math.round(qty * price.amount);
    const lineSubtotal = Math.round((lineTotal * 100) / (100 + rate));
    return {
      priceAtOrder: Math.round((price.amount * 100) / (100 + rate)),
      gstRate: rate,
      lineSubtotal,
      lineGst: lineTotal - lineSubtotal,
    };
  }
  const lineSubtotal = Math.round(qty * price.amount);
  return {
    priceAtOrder: price.amount,
    gstRate: rate,
    lineSubtotal,
    lineGst: Math.round((lineSubtotal * rate) / 100),
  };
}

/** Line amounts and order totals. delivery is the vendor's charge in paise. */
export function computeOrderTotals(lines: PricedLine[], delivery = 0): { lines: LineMoney[]; totals: IOrderTotals } {
  const money = lines.map(lineMoney);
  const subtotal = money.reduce((sum, l) => sum + l.lineSubtotal, 0);
  const gst = money.reduce((sum, l) => sum + l.lineGst, 0);
  const deliveryPaise = Math.max(0, Math.round(delivery));
  return { lines: money, totals: { subtotal, gst, delivery: deliveryPaise, grand: subtotal + gst + deliveryPaise } };
}

/**
 * Plan Q3 default: each vendor may set a minimum order and a delivery charge.
 * The minimum is checked on the goods total including GST, before delivery.
 * Returns the shortfall in paise, or 0 when the order is big enough.
 */
export function belowMinimumBy(totals: Pick<IOrderTotals, "subtotal" | "gst">, minOrderValue: number): number {
  const goods = totals.subtotal + totals.gst;
  return minOrderValue > 0 && goods < minOrderValue ? minOrderValue - goods : 0;
}

/** Paise per unit including GST */
export const unitPriceWithGst = (priceAtOrder: number, gstRate: number) => Math.round((priceAtOrder * (100 + gstRate)) / 100);
