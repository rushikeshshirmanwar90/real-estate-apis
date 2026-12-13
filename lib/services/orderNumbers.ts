import type { ClientSession } from "mongoose";
import { nextSequence } from "@/lib/models/Xsite/Counter";
import { Vendor } from "@/lib/models/Xsite/Vendor";

// Readable order numbers (Xsite-Vendor-Plan.md step 15): VND-<vendor code>-<counter>,
// e.g. VND-0042-000017 is shop 42's 17th order. Each vendor gets a code the first
// time it receives an order, and each vendor counts its own orders from 1.
// Codes past 9999 and counters past 999999 simply get longer.

export const formatOrderNo = (vendorCode: number, seq: number) =>
  `VND-${String(vendorCode).padStart(4, "0")}-${String(seq).padStart(6, "0")}`;

/**
 * The vendor's code, giving it one if it has none. Two orders racing for a new
 * vendor both end with the same code: only the first write sticks, and the other
 * number is simply never used.
 */
export async function ensureVendorCode(vendorId: string, session?: ClientSession): Promise<number> {
  const opts = session ? { session } : {};
  const current = (await Vendor.findById(vendorId, "code", opts).lean()) as { code?: number } | null;
  if (!current) throw new Error(`Vendor ${vendorId} not found`);
  if (current.code) return current.code;

  const code = await nextSequence("vendor-code", session);
  const updated = (await Vendor.findOneAndUpdate(
    { _id: vendorId, code: { $exists: false } },
    { $set: { code } },
    { new: true, projection: "code", lean: true, ...opts }
  )) as { code?: number } | null;
  if (updated?.code) return updated.code;

  // Someone else set it first
  const winner = (await Vendor.findById(vendorId, "code", opts).lean()) as { code?: number } | null;
  if (!winner?.code) throw new Error(`Couldn't give vendor ${vendorId} a code`);
  return winner.code;
}

/** The next order number for this vendor. */
export async function nextOrderNo(vendorId: string, session?: ClientSession): Promise<string> {
  const code = await ensureVendorCode(vendorId, session);
  const seq = await nextSequence(`order:${vendorId}`, session);
  return formatOrderNo(code, seq);
}
