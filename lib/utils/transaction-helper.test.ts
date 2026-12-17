// requireTransaction (plan step 2): money writes run in one transaction, or stop.
import mongoose from "mongoose";
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import { requireTransaction, TransactionsUnavailableError } from "./transaction-helper";

const Thing = mongoose.model("TxThing", new mongoose.Schema({ n: Number }));

beforeAll(async () => {
  await startTestDatabase();
  await Thing.createCollection();
}, 120000);
afterAll(stopTestDatabase);
beforeEach(clearTestDatabase);

describe("requireTransaction", () => {
  it("saves everything when the work succeeds", async () => {
    await requireTransaction(async (session) => {
      await Thing.create([{ n: 1 }], { session });
      await Thing.create([{ n: 2 }], { session });
    });
    expect(await Thing.countDocuments()).toBe(2);
  });

  it("leaves nothing saved when the work fails halfway", async () => {
    await expect(
      requireTransaction(async (session) => {
        await Thing.create([{ n: 1 }], { session });
        throw new Error("boom");
      })
    ).rejects.toThrow("boom");
    expect(await Thing.countDocuments()).toBe(0);
  });

  it("stops with an error, and writes nothing, when the database has no transactions", async () => {
    jest.spyOn(mongoose.connection.db!, "admin").mockReturnValue({
      command: async () => ({ isWritablePrimary: true }), // a standalone server: no setName
    } as never);
    let ran = false;
    await expect(
      requireTransaction(async () => {
        ran = true;
      }, { forceCheck: true })
    ).rejects.toBeInstanceOf(TransactionsUnavailableError);
    expect(ran).toBe(false);
    jest.restoreAllMocks();
  });
});
