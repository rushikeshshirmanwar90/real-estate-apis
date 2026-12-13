import type { ClientSession } from "mongoose";
import { Model, model, models, Schema } from "mongoose";

// Named counters that only go up (Xsite-Vendor-Plan.md step 15). One document per
// counter: _id is its name ("vendor-code", "order:<vendorId>"), seq the last value
// handed out. A single findOneAndUpdate with $inc makes each value unique, even
// with many servers taking numbers at once. Numbers are never reused, so a failed
// order may leave a gap; that is fine for order numbers.

export interface ICounter {
  _id: string;
  seq: number;
}

const CounterSchema = new Schema<ICounter>(
  {
    _id: { type: String, required: true },
    seq: { type: Number, required: true, default: 0 },
  },
  { versionKey: false }
);

let Counter: Model<ICounter>;
try {
  Counter = (models.Counter as Model<ICounter>) || model<ICounter>("Counter", CounterSchema);
} catch {
  Counter = model<ICounter>("Counter", CounterSchema);
}

/** The next value of a counter, starting at 1. */
export async function nextSequence(name: string, session?: ClientSession): Promise<number> {
  const doc = (await Counter.findOneAndUpdate(
    { _id: name },
    { $inc: { seq: 1 } },
    { upsert: true, new: true, lean: true, ...(session ? { session } : {}) }
  )) as ICounter | null;
  if (!doc || typeof doc.seq !== "number") throw new Error(`Counter ${name} did not return a value`);
  return doc.seq;
}

export { Counter };
