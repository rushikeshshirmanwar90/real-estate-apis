// A throwaway MongoDB for jest tests: a one-node replica set started on this
// machine by mongodb-memory-server, so transactions and two-writes-at-once run
// against a real server. It never connects anywhere else: the URI must point at
// 127.0.0.1, and DB_URL is cleared so the app's own connect() can't be used.
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";

let replSet: MongoMemoryReplSet | null = null;

export async function startTestDatabase(): Promise<void> {
  delete process.env.DB_URL;
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
  const uri = replSet.getUri();
  if (!/^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri)) {
    await replSet.stop();
    throw new Error(`Refusing to run tests against a non-local database: ${uri}`);
  }
  await mongoose.connect(uri, { dbName: "payments-test" });
}

export async function stopTestDatabase(): Promise<void> {
  await mongoose.disconnect();
  if (replSet) await replSet.stop();
  replSet = null;
}

/** Empties every collection, keeping indexes */
export async function clearTestDatabase(): Promise<void> {
  const db = mongoose.connection.db;
  if (!db) return;
  for (const c of await db.collections()) await c.deleteMany({});
}

/**
 * Lets the first `count` reads of a model's documents wait for each other, so
 * every request has read the same old values before any of them writes. This is
 * how a real "two requests at the same moment" race is made to happen every time.
 * Later reads (retries) pass straight through.
 */
export function holdReadsUntilAll(modelName: string, count: number): () => void {
  const QueryProto = mongoose.Query.prototype as unknown as { exec: (...args: unknown[]) => Promise<unknown> };
  const originalExec = QueryProto.exec;
  let arrived = 0;
  let release: () => void = () => undefined;
  const allArrived = new Promise<void>((resolve) => (release = resolve));
  QueryProto.exec = async function (this: mongoose.Query<unknown, unknown>, ...args: unknown[]) {
    const isRead = ["findOne", "find"].includes(this.op ?? "");
    if (isRead && this.model?.modelName === modelName && arrived < count) {
      const result = await originalExec.apply(this, args);
      arrived += 1;
      if (arrived === count) release();
      await allArrived;
      return result;
    }
    return originalExec.apply(this, args);
  };
  return () => {
    QueryProto.exec = originalExec;
  };
}
