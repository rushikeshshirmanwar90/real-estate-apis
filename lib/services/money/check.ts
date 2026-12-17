// The nightly money check (plan step 9): each bill's `paid` against its payments.
import { Types } from "mongoose";
import connect from "@/lib/db";
import { Bill } from "@/lib/models/Xsite/Bill";
import { PayeePayment } from "@/lib/models/Xsite/PayeePayment";

export interface BillMismatch {
  billId: string;
  clientId: string;
  /** `paid` as stored on the bill (paise) */
  billPaid: number;
  /** Allocations of payments, less those of reversals (paise) */
  fromPayments: number;
}

/** Bills whose `paid` differs from their payments. Empty when everything agrees. */
export async function findBillMismatches(filter: { clientId?: string | Types.ObjectId } = {}): Promise<BillMismatch[]> {
  await connect();
  const match = filter.clientId ? { clientId: new Types.ObjectId(String(filter.clientId)) } : {};
  const [sums, bills] = await Promise.all([
    PayeePayment.aggregate([
      { $match: match },
      { $unwind: "$allocations" },
      {
        $group: {
          _id: "$allocations.billId",
          total: { $sum: { $cond: [{ $ifNull: ["$reversesId", false] }, { $multiply: ["$allocations.amount", -1] }, "$allocations.amount"] } },
        },
      },
    ]),
    Bill.find(match).select("clientId paid").lean(),
  ]);
  const fromPayments = new Map<string, number>(sums.map((s) => [String(s._id), s.total as number]));
  const seen = new Set<string>();
  const found: BillMismatch[] = [];
  for (const bill of bills) {
    const key = String(bill._id);
    seen.add(key);
    const expected = fromPayments.get(key) ?? 0;
    if (expected !== bill.paid) {
      found.push({ billId: key, clientId: String(bill.clientId), billPaid: bill.paid, fromPayments: expected });
    }
  }
  return found;
}

/** Runs the check and, if anything differs, sends the list with `send`. */
export async function runMoneyCheck(send: (subject: string, text: string) => Promise<void>) {
  const mismatches = await findBillMismatches();
  if (mismatches.length > 0) {
    const lines = mismatches
      .slice(0, 50)
      .map((m) => `Bill ${m.billId} (company ${m.clientId}): bill says paid ${m.billPaid / 100}, payments say ${m.fromPayments / 100}`);
    if (mismatches.length > 50) lines.push(`...and ${mismatches.length - 50} more`);
    await send(`Money check: ${mismatches.length} bill(s) do not match their payments`, lines.join("\n"));
  }
  return { checked: true, mismatches: mismatches.length };
}
