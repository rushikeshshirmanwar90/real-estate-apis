import {
  ConflictError,
  dueOf,
  hasMovedStock,
  isShownInList,
  paymentStatusFor,
  retryOnConflict,
  stripUsedUpBatches,
  unchangedSince,
  vendorKey,
  wasUsedOrMoved,
} from "./materialStock";

describe("dueOf", () => {
  it("is the bill minus what was paid", () => {
    expect(dueOf({ totalCost: 35000, amountPaid: 20000, paymentStatus: "partial" })).toBe(15000);
  });
  it("uses the original bill once stock moved out (billAmount)", () => {
    expect(dueOf({ totalCost: 14000, billAmount: 35000, amountPaid: 20000, paymentStatus: "partial" })).toBe(15000);
  });
  it("is 0 for stock moved in (billAmount 0) and for batches without a payment status", () => {
    expect(dueOf({ totalCost: 7000, billAmount: 0, paymentStatus: "unpaid" })).toBe(0);
    expect(dueOf({ totalCost: 7000 })).toBe(0);
  });
  it("is never below 0", () => {
    expect(dueOf({ totalCost: 100, amountPaid: 150, paymentStatus: "full" })).toBe(0);
  });
});

describe("paymentStatusFor", () => {
  it.each([
    [35000, 35000, "full"],
    [35000, 34999.995, "full"],
    [35000, 1, "partial"],
    [35000, 0, "unpaid"],
    [0, 0, "unpaid"],
  ])("bill %d paid %d is %s", (bill, paid, status) => {
    expect(paymentStatusFor(bill, paid)).toBe(status);
  });
});

describe("isShownInList", () => {
  const usedUpUnpaid = { qnt: 0, totalCost: 35000, amountPaid: 0, paymentStatus: "unpaid" as const };
  const usedUpPaid = { qnt: 0, totalCost: 35000, amountPaid: 35000, paymentStatus: "full" as const };
  it("leaves out every batch at 0 by default", () => {
    expect(isShownInList(usedUpUnpaid)).toBe(false);
    expect(isShownInList({ qnt: 1 })).toBe(true);
  });
  it("with includeUsedUp shows a batch at 0 only while money is due", () => {
    expect(isShownInList(usedUpUnpaid, true)).toBe(true);
    expect(isShownInList(usedUpPaid, true)).toBe(false);
  });
});

describe("wasUsedOrMoved", () => {
  it("is false for an untouched purchase", () => {
    expect(wasUsedOrMoved({ qnt: 100, perUnitCost: 350, totalCost: 35000 })).toBe(false);
  });
  it("is true once some was used (quantity × rate below totalCost)", () => {
    expect(wasUsedOrMoved({ qnt: 40, perUnitCost: 350, totalCost: 35000 })).toBe(true);
  });
  it("is true once some moved out, and false for stock moved in", () => {
    expect(wasUsedOrMoved({ qnt: 60, perUnitCost: 350, totalCost: 21000, billAmount: 35000 })).toBe(true);
    expect(wasUsedOrMoved({ qnt: 60, perUnitCost: 350, totalCost: 21000, billAmount: 0 })).toBe(false);
  });
  it("hasMovedStock counts billAmount 0 too", () => {
    expect(hasMovedStock({ billAmount: 0 })).toBe(true);
    expect(hasMovedStock({})).toBe(false);
  });
});

it("vendorKey ignores capitals and extra spaces", () => {
  expect(vendorKey("  Shree   Traders ")).toBe(vendorKey("shree traders"));
  expect(vendorKey(undefined)).toBe("");
});

it("stripUsedUpBatches filters every MaterialAvailable list and keeps the rest", () => {
  const answer = {
    name: "Ravi",
    assignedProjects: [{ name: "Site A", MaterialAvailable: [{ qnt: 0 }, { qnt: 5 }], MaterialUsed: [{ qnt: 3 }] }],
  };
  expect(stripUsedUpBatches(answer)).toEqual({
    name: "Ravi",
    assignedProjects: [{ name: "Site A", MaterialAvailable: [{ qnt: 5 }], MaterialUsed: [{ qnt: 3 }] }],
  });
  expect(answer.assignedProjects[0].MaterialAvailable).toHaveLength(2);
});

it("unchangedSince requires missing fields to still be missing", () => {
  expect(unchangedSince({ _id: "x", amountPaid: 100 }, ["amountPaid", "billAmount"])).toEqual({
    _id: "x",
    amountPaid: 100,
    billAmount: null,
  });
});

describe("retryOnConflict", () => {
  it("tries again after a conflict", async () => {
    let n = 0;
    await expect(retryOnConflict(async () => (++n < 3 ? "conflict" : "done"))).resolves.toBe("done");
    expect(n).toBe(3);
  });
  it("gives up after 3 conflicts", async () => {
    await expect(retryOnConflict(async () => "conflict")).rejects.toBeInstanceOf(ConflictError);
  });
});
