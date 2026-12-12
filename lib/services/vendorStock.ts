// Stock rules for vendor products (Xsite-Vendor-Plan.md step 8), shared by the
// models, the stock API (step 10) and ordering (step 17), so every quantity
// change follows the same arithmetic.

/**
 * The xsite app's material units (components/details/materialform/constants.ts
 * UNIT_OPTIONS). Vendor products use the same ones, so a delivered order becomes
 * project stock without conversion (plan step 19).
 */
export const MATERIAL_UNITS = [
  "kg",
  "bags",
  "pieces",
  "brass",
  "cubic feet",
  "cubic meter",
  "liters",
  "boxes",
  "sqft",
  "meter",
  "sheets",
  "tons",
] as const;
export type MaterialUnit = (typeof MATERIAL_UNITS)[number];

export const GST_RATES = [0, 5, 12, 18, 40] as const;

export type StockStatus = "available" | "low" | "out";
export const STOCK_STATUSES: StockStatus[] = ["available", "low", "out"];

export type MovementType = "inward" | "adjust" | "reserve" | "release" | "dispatch" | "return";
export const MOVEMENT_TYPES: MovementType[] = ["inward", "adjust", "reserve", "release", "dispatch", "return"];

/** Quantities can be fractional (0.5 brass, 12.5 kg); keep 3 decimals so sums don't drift. */
export const roundQty = (n: number) => Math.round(n * 1000) / 1000;

/** What can still be sold: stock on hand minus what open orders have reserved. */
export const freeQty = (p: { qtyOnHand?: number; qtyReserved?: number }) =>
  roundQty((p.qtyOnHand ?? 0) - (p.qtyReserved ?? 0));

/**
 * In stock / Low / Out, worked out on the server only (plan step 8):
 *   out        nothing free to sell (on hand minus reserved is 0 or less)
 *   low        free quantity at or below the reorder level
 *   available  otherwise
 */
export const computeStatus = (p: { qtyOnHand?: number; qtyReserved?: number; reorderLevel?: number }): StockStatus => {
  const free = freeQty(p);
  if (free <= 0) return "out";
  if (free <= (p.reorderLevel ?? 0)) return "low";
  return "available";
};

/**
 * How one stock movement changes a product, for a movement of `qty` (always positive):
 *   inward    goods received into the shop        on hand +qty
 *   adjust    count correction (up or down)        on hand ±qty  (direction required)
 *   reserve   held for a placed order              reserved +qty
 *   release   order rejected/cancelled             reserved -qty
 *   dispatch  reserved goods leave the shop        on hand -qty, reserved -qty
 *   return    goods come back from a builder       on hand +qty
 */
export const movementChanges = (
  type: MovementType,
  qty: number,
  direction?: "up" | "down"
): { onHandChange: number; reservedChange: number } => {
  if (!(qty > 0) || !Number.isFinite(qty)) throw new Error("Movement quantity must be a positive number");
  const q = roundQty(qty);
  switch (type) {
    case "inward":
    case "return":
      return { onHandChange: q, reservedChange: 0 };
    case "adjust":
      if (direction !== "up" && direction !== "down") throw new Error("An adjustment needs a direction (up or down)");
      return { onHandChange: direction === "up" ? q : -q, reservedChange: 0 };
    case "reserve":
      return { onHandChange: 0, reservedChange: q };
    case "release":
      return { onHandChange: 0, reservedChange: -q };
    case "dispatch":
      return { onHandChange: -q, reservedChange: -q };
    default:
      throw new Error(`Unknown movement type: ${String(type)}`);
  }
};

/** True when a movement's recorded changes are the ones its type allows. */
export const isConsistentMovement = (m: {
  type: MovementType;
  qty: number;
  onHandChange: number;
  reservedChange: number;
}): boolean => {
  try {
    if (m.type === "adjust") {
      const dir = m.onHandChange > 0 ? "up" : "down";
      const expected = movementChanges("adjust", m.qty, dir);
      return expected.onHandChange === m.onHandChange && m.reservedChange === 0;
    }
    const expected = movementChanges(m.type, m.qty);
    return expected.onHandChange === m.onHandChange && expected.reservedChange === m.reservedChange;
  } catch {
    return false;
  }
};

/**
 * Applies a movement to current quantities and says whether the result is allowed:
 * nothing may go below zero, and on hand may never drop below what is reserved
 * (plan step 10: "refuse any change that would take qtyOnHand below qtyReserved").
 */
export const applyMovement = (
  current: { qtyOnHand: number; qtyReserved: number },
  change: { onHandChange: number; reservedChange: number }
): { ok: true; qtyOnHand: number; qtyReserved: number } | { ok: false; reason: string } => {
  const qtyOnHand = roundQty(current.qtyOnHand + change.onHandChange);
  const qtyReserved = roundQty(current.qtyReserved + change.reservedChange);
  if (qtyReserved < 0) return { ok: false, reason: "Can't release more than is reserved" };
  if (qtyOnHand < 0) return { ok: false, reason: "Not enough stock" };
  if (qtyOnHand < qtyReserved) {
    return { ok: false, reason: `Only ${freeQty(current)} free to sell; the rest is reserved for orders` };
  }
  return { ok: true, qtyOnHand, qtyReserved };
};

// ---------------------------------------------------------------------------
// Atomic stock updates (plan step 10)
//
// A stock change is one MongoDB update: the filter only matches while the change
// is allowed, and an update pipeline applies it and works the status out again
// in the same operation. Two changes at the same moment can't both pass the
// check on stale numbers, and the status can never disagree with the quantities.
// ---------------------------------------------------------------------------

const rounded = (expr: unknown) => ({ $round: [expr, 3] });

/**
 * Extra filter that matches only while applying `change` keeps
 * 0 <= qtyReserved <= qtyOnHand (the same rule as applyMovement).
 */
export const stockGuard = (change: { onHandChange: number; reservedChange: number }) => ({
  $expr: {
    $and: [
      { $gte: [rounded({ $add: ["$qtyReserved", change.reservedChange] }), 0] },
      {
        $gte: [
          rounded({ $add: ["$qtyOnHand", change.onHandChange] }),
          rounded({ $add: ["$qtyReserved", change.reservedChange] }),
        ],
      },
    ],
  },
});

/** Update pipeline that applies `change` and recomputes status like computeStatus. */
export const stockUpdatePipeline = (change: { onHandChange: number; reservedChange: number }) => {
  const free = rounded({ $subtract: ["$qtyOnHand", "$qtyReserved"] });
  return [
    {
      $set: {
        qtyOnHand: rounded({ $add: ["$qtyOnHand", change.onHandChange] }),
        qtyReserved: rounded({ $add: ["$qtyReserved", change.reservedChange] }),
      },
    },
    {
      $set: {
        status: {
          $switch: {
            branches: [
              { case: { $lte: [free, 0] }, then: "out" },
              { case: { $lte: [free, { $ifNull: ["$reorderLevel", 0] }] }, then: "low" },
            ],
            default: "available",
          },
        },
        // Pipeline updates skip Mongoose timestamps
        updatedAt: "$$NOW",
      },
    },
  ];
};
