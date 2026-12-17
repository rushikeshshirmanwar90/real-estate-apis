// Payee, Bill and PayeePayment (plan step 8): whole-paise checks and a refused
// duplicate for every unique index. Runs on the local test replica set.
import { Types } from "mongoose";
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import { Payee, nameKeyOf } from "./Payee";
import { Bill } from "./Bill";
import { PayeePayment } from "./PayeePayment";

const id = () => new Types.ObjectId();
const clientId = id();
const projectId = id();

beforeAll(async () => {
  await startTestDatabase();
  await Promise.all([Payee.syncIndexes(), Bill.syncIndexes(), PayeePayment.syncIndexes()]);
}, 120000);
afterAll(stopTestDatabase);
beforeEach(clearTestDatabase);

const dup = (p: Promise<unknown>) => expect(p).rejects.toMatchObject({ code: 11000 });

describe("Payee", () => {
  it("makes one name key from names that differ in capitals and spaces", () => {
    expect(nameKeyOf("  Shree   Traders ")).toBe("shree traders");
    expect(nameKeyOf("SHREE traders")).toBe("shree traders");
  });

  it("refuses the same vendor name twice for a company, but not for another type or company", async () => {
    await Payee.create({ clientId, type: "vendor", name: "Shree Traders" });
    await dup(Payee.create({ clientId, type: "vendor", name: "shree  TRADERS" }));
    await Payee.create({ clientId, type: "contractor", name: "Shree Traders" });
    await Payee.create({ clientId: id(), type: "vendor", name: "Shree Traders" });
  });
});

describe("Bill", () => {
  const base = () => ({ clientId, projectId, payeeId: id(), kind: "material", total: 100000, status: "open" });

  it("keeps money in whole paise", async () => {
    await expect(Bill.create({ ...base(), total: 100.5 })).rejects.toThrow(/whole number of paise/);
    await expect(Bill.create({ ...base(), discount: -1 })).rejects.toThrow();
    await expect(Bill.create({ ...base(), items: [{ name: "Cement", unit: "bag", qty: 1, rate: 10.5, amount: 10 }] })).rejects.toThrow();
  });

  it("refuses discount + held + paid above the total", async () => {
    await expect(Bill.create({ ...base(), discount: 60000, held: 30000, paid: 20000 })).rejects.toThrow(/above the total/);
  });

  it("refuses a second bill with the same sourceKey in a company, allows many without one", async () => {
    await Bill.create({ ...base(), sourceKey: "batch:1" });
    await dup(Bill.create({ ...base(), sourceKey: "batch:1" }));
    await Bill.create(base());
    await Bill.create(base());
  });
});

describe("PayeePayment", () => {
  const base = () => ({ clientId, payeeId: id(), amount: 5000, date: new Date(), method: "cash", recordedBy: id() });

  it("needs a positive whole-paise amount", async () => {
    await expect(PayeePayment.create({ ...base(), amount: 0 })).rejects.toThrow();
    await expect(PayeePayment.create({ ...base(), amount: 10.5 })).rejects.toThrow(/whole number of paise/);
    await expect(PayeePayment.create({ ...base(), method: "gift" })).rejects.toThrow();
  });

  it("refuses the same requestId twice for a company", async () => {
    await PayeePayment.create({ ...base(), requestId: "r1" });
    await dup(PayeePayment.create({ ...base(), requestId: "r1" }));
    await PayeePayment.create({ ...base(), clientId: id(), requestId: "r1" });
  });

  it("refuses to reverse the same payment twice", async () => {
    const original = id();
    await PayeePayment.create({ ...base(), reversesId: original, reason: "wrong" });
    await dup(PayeePayment.create({ ...base(), reversesId: original, reason: "again" }));
    await PayeePayment.create(base());
    await PayeePayment.create(base());
  });

  it("needs a reason on a reversal", async () => {
    await expect(PayeePayment.create({ ...base(), reversesId: id() })).rejects.toThrow(/reason/);
  });
});
