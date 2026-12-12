import { applyMovement, computeStatus, freeQty, isConsistentMovement, movementChanges, roundQty } from "./vendorStock";

describe("computeStatus (plan step 8)", () => {
  it("is out when nothing is free to sell", () => {
    expect(computeStatus({ qtyOnHand: 0, qtyReserved: 0, reorderLevel: 10 })).toBe("out");
    expect(computeStatus({ qtyOnHand: 20, qtyReserved: 20, reorderLevel: 0 })).toBe("out"); // all reserved
    expect(computeStatus({})).toBe("out"); // a new product at zero stock
  });

  it("is low when free stock is at or below the reorder level", () => {
    expect(computeStatus({ qtyOnHand: 60, qtyReserved: 10, reorderLevel: 50 })).toBe("low"); // 50 free = level
    expect(computeStatus({ qtyOnHand: 30, qtyReserved: 0, reorderLevel: 50 })).toBe("low");
    expect(computeStatus({ qtyOnHand: 0.5, qtyReserved: 0, reorderLevel: 2 })).toBe("low"); // half a brass
  });

  it("is available above the reorder level", () => {
    expect(computeStatus({ qtyOnHand: 61, qtyReserved: 10, reorderLevel: 50 })).toBe("available");
    expect(computeStatus({ qtyOnHand: 1, qtyReserved: 0, reorderLevel: 0 })).toBe("available");
  });

  it("isn't fooled by decimal rounding", () => {
    // 0.3 - 0.2 - 0.1 would be -2.7e-17 in plain floating point
    expect(freeQty({ qtyOnHand: roundQty(0.1 + 0.2), qtyReserved: 0.3 })).toBe(0);
    expect(computeStatus({ qtyOnHand: roundQty(0.1 + 0.2), qtyReserved: 0.3, reorderLevel: 0 })).toBe("out");
  });
});

describe("movementChanges", () => {
  it("gives each movement type its effect", () => {
    expect(movementChanges("inward", 100)).toEqual({ onHandChange: 100, reservedChange: 0 });
    expect(movementChanges("return", 5)).toEqual({ onHandChange: 5, reservedChange: 0 });
    expect(movementChanges("adjust", 3, "up")).toEqual({ onHandChange: 3, reservedChange: 0 });
    expect(movementChanges("adjust", 3, "down")).toEqual({ onHandChange: -3, reservedChange: 0 });
    expect(movementChanges("reserve", 20)).toEqual({ onHandChange: 0, reservedChange: 20 });
    expect(movementChanges("release", 20)).toEqual({ onHandChange: 0, reservedChange: -20 });
    expect(movementChanges("dispatch", 20)).toEqual({ onHandChange: -20, reservedChange: -20 });
  });

  it("refuses a zero, negative or missing quantity and an adjustment without direction", () => {
    expect(() => movementChanges("inward", 0)).toThrow(/positive/);
    expect(() => movementChanges("inward", -5)).toThrow(/positive/);
    expect(() => movementChanges("inward", Number.NaN)).toThrow(/positive/);
    expect(() => movementChanges("adjust", 5)).toThrow(/direction/);
    expect(() => movementChanges("steal" as never, 5)).toThrow(/Unknown/);
  });
});

describe("isConsistentMovement", () => {
  it("accepts recorded changes that match the type", () => {
    expect(isConsistentMovement({ type: "dispatch", qty: 4, onHandChange: -4, reservedChange: -4 })).toBe(true);
    expect(isConsistentMovement({ type: "adjust", qty: 2, onHandChange: -2, reservedChange: 0 })).toBe(true);
  });

  it("rejects changes that don't", () => {
    expect(isConsistentMovement({ type: "inward", qty: 4, onHandChange: -4, reservedChange: 0 })).toBe(false);
    expect(isConsistentMovement({ type: "reserve", qty: 4, onHandChange: 4, reservedChange: 4 })).toBe(false);
    expect(isConsistentMovement({ type: "adjust", qty: 2, onHandChange: 3, reservedChange: 0 })).toBe(false);
    expect(isConsistentMovement({ type: "adjust", qty: 2, onHandChange: 2, reservedChange: 1 })).toBe(false);
  });
});

describe("applyMovement", () => {
  const stock = { qtyOnHand: 100, qtyReserved: 30 };

  it("applies allowed movements", () => {
    expect(applyMovement(stock, movementChanges("inward", 50))).toEqual({ ok: true, qtyOnHand: 150, qtyReserved: 30 });
    expect(applyMovement(stock, movementChanges("reserve", 70))).toEqual({ ok: true, qtyOnHand: 100, qtyReserved: 100 });
    expect(applyMovement(stock, movementChanges("dispatch", 30))).toEqual({ ok: true, qtyOnHand: 70, qtyReserved: 0 });
  });

  it("never lets on hand drop below what is reserved (plan step 10)", () => {
    const result = applyMovement(stock, movementChanges("adjust", 71, "down"));
    expect(result).toEqual({ ok: false, reason: expect.stringMatching(/Only 70 free/) });
    expect(applyMovement(stock, movementChanges("reserve", 71)).ok).toBe(false); // over-booking
  });

  it("never goes below zero", () => {
    expect(applyMovement(stock, movementChanges("release", 31))).toEqual({ ok: false, reason: expect.stringMatching(/release more/) });
    expect(applyMovement({ qtyOnHand: 5, qtyReserved: 0 }, movementChanges("adjust", 6, "down")).ok).toBe(false);
  });
});

// The database update (stockGuard + stockUpdatePipeline) must decide exactly like
// the plain rules (applyMovement + computeStatus), for any stock and any change.
import fc from "fast-check";
import { applyPipeline, evalExpr } from "@/test-utils/mongoExpr";
import { stockGuard, stockUpdatePipeline, type MovementType } from "./vendorStock";

describe("atomic stock update matches the stock rules", () => {
  const qty = fc.integer({ min: 0, max: 5000 }).map((n) => n / 4); // quarters: 0, 0.25, 0.5 ...

  it("allows, refuses and recomputes status exactly like applyMovement/computeStatus", () => {
    fc.assert(
      fc.property(
        qty,
        qty,
        qty,
        fc.constantFrom<MovementType>("inward", "adjust", "reserve", "release", "dispatch", "return"),
        fc.integer({ min: 1, max: 4000 }).map((n) => n / 4),
        fc.constantFrom<"up" | "down">("up", "down"),
        (a, b, reorderLevel, type, moveQty, direction) => {
          const qtyOnHand = Math.max(a, b);
          const qtyReserved = Math.min(a, b); // a valid starting point
          const doc = { qtyOnHand, qtyReserved, reorderLevel, status: computeStatus({ qtyOnHand, qtyReserved, reorderLevel }) };
          const change = movementChanges(type, moveQty, direction);

          const expected = applyMovement({ qtyOnHand, qtyReserved }, change);
          const allowed = evalExpr(doc, stockGuard(change).$expr);
          expect(allowed).toBe(expected.ok);

          if (expected.ok) {
            const after = applyPipeline<Record<string, unknown>>(doc, stockUpdatePipeline(change));
            expect(after.qtyOnHand).toBe(expected.qtyOnHand);
            expect(after.qtyReserved).toBe(expected.qtyReserved);
            expect(after.status).toBe(computeStatus({ ...expected, reorderLevel }));
            expect(after.updatedAt).toBeInstanceOf(Date);
          }
        }
      ),
      { numRuns: 2000 }
    );
  });
});
