// Step 20: the PDF shows the same numbers as the Cost Summary: cost, paid and due, the works of a contract, material by work.
import { costReportHtml, parseCostReport } from "./costReport";

const base = { projectName: "Site A", generatedBy: "Owner", clientId: "c1" };
const html = (body: unknown) => costReportHtml(parseCostReport(body), "Build Co");

describe("contractor report", () => {
  const row = {
    name: "Ramesh K", contractType: "Civil Work", totalAmount: 1500000, totalPaid: 250000, cost: 340000, due: 73000,
    works: [
      { name: "Slab", unit: "sqft", planned: 5000, done: 1400, rate: 180, amount: 900000 },
      { name: "Plaster", unit: "sqft", planned: 12000, done: 2000, rate: 35, amount: 420000 },
    ],
    payments: [],
  };

  it("shows each work with planned and done quantity, rate and amount", () => {
    const out = html({ ...base, type: "contractor", rows: [row] });
    for (const s of ["Slab", "Plaster", "5,000", "1,400", "₹180.00", "₹9,00,000.00"]) expect(out).toContain(s);
  });

  it("totals are cost (approved work), paid and due, the same as the Cost Summary", () => {
    const out = html({ ...base, type: "contractor", rows: [row] });
    expect(out).toContain("₹3,40,000");
    expect(out).toContain("₹2,50,000");
    expect(out).toContain("₹73,000");
    expect(out).not.toContain("₹15,00,000");
  });

  it("an old app's rows (no cost) print as before", () => {
    const out = html({ ...base, type: "contractor", rows: [{ name: "Old", totalAmount: 100000, totalPaid: 40000, payments: [] }] });
    expect(out).toContain("₹1,00,000");
    expect(out).not.toContain("Works and rates");
  });
});

describe("material report", () => {
  const rows = [{ name: "Cement", unit: "bags", totalImported: 100, totalUsed: 58, currentlyAvailable: 42, perUnitCost: 350, totalCost: 35000, paid: 30000, due: 5000, vendors: ["Shree Traders"] }];

  it("adds amount, paid and due per material, and the vendor", () => {
    const out = html({ ...base, type: "material", rows });
    for (const s of ["Paid", "Due", "₹30,000.00", "₹5,000.00", "Shree Traders"]) expect(out).toContain(s);
  });

  it("adds the material used for each work, with a Not selected row", () => {
    const out = html({
      ...base, type: "material", rows,
      workUsage: [
        { work: "Plaster", material: "Cement", unit: "bags", qty: 50, cost: 17500 },
        { work: "Not selected", material: "Cement", unit: "bags", qty: 8, cost: 2800 },
      ],
    });
    for (const s of ["Used for each work", "Plaster", "Not selected", "₹17,500.00", "₹2,800.00"]) expect(out).toContain(s);
  });

  it("an old app's rows (no paid or due, no work list) print as before", () => {
    const out = html({ ...base, type: "material", rows: [{ ...rows[0], paid: undefined, due: undefined }] });
    expect(out).not.toContain("Used for each work");
    expect(out).not.toContain("<th class=\"r\">Due</th>");
  });
});

describe("equipment and other costs", () => {
  it("are paid on the day entered: paid is the total and due is 0", () => {
    const out = html({ ...base, type: "other", rows: [{ title: "Permit", amount: 5000 }] });
    expect(out).toContain("Paid");
    expect(out).toContain("Due");
    expect(out).toContain("₹0");
  });
});
