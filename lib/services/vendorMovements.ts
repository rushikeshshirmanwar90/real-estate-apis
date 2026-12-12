// How the vendor API returns stock movements (Xsite-Vendor-Plan.md step 10)

export const MOVEMENT_LABELS: Record<string, string> = {
  inward: "Goods in",
  adjust: "Correction",
  reserve: "Reserved for order",
  release: "Order released",
  dispatch: "Dispatched",
  return: "Returned",
};

export interface MovementSource {
  _id: unknown;
  productId: unknown;
  type: string;
  qty: number;
  onHandChange: number;
  reservedChange: number;
  balanceAfter: number;
  reservedAfter: number;
  note?: string | null;
  byUserId?: string | null;
  refOrderId?: unknown;
  at?: Date | string | null;
}

export const toMovementRow = (m: MovementSource, product?: { name?: string; unit?: string } | null) => ({
  _id: String(m._id),
  productId: String(m.productId),
  ...(product !== undefined ? { productName: product?.name ?? null, unit: product?.unit ?? null } : {}),
  type: m.type,
  label: MOVEMENT_LABELS[m.type] ?? m.type,
  qty: m.qty,
  onHandChange: m.onHandChange,
  reservedChange: m.reservedChange,
  balanceAfter: m.balanceAfter,
  reservedAfter: m.reservedAfter,
  freeAfter: Math.round((m.balanceAfter - m.reservedAfter) * 1000) / 1000,
  note: m.note ?? null,
  byUserId: m.byUserId ?? null,
  refOrderId: m.refOrderId ? String(m.refOrderId) : null,
  at: m.at ?? null,
});
