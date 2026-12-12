jest.mock("@/lib/db", () => ({ __esModule: true, default: jest.fn(async () => undefined) }));

import { normalizeUnit, readImportCsv, rupeesToPaise } from "./vendorImport";
import { parseCsvRows, toCsv } from "@/lib/utils/csv";

describe("readImportCsv", () => {
  it("understands the header names people use and numbers rows like the spreadsheet", () => {
    const { rows, ignoredColumns } = readImportCsv(
      "Item Name,Category,UOM,Rate,GST %,Stock,Min Stock,Remarks\nRiver Sand,Aggregates,brass,4500,5,12,2,fresh lot\n\n,,,,,,,\nPPC Cement,Cement,bag,380,18,100,50,"
    );
    expect(ignoredColumns).toEqual(["Remarks"]);
    expect(rows).toEqual([
      { row: 2, values: { name: "River Sand", category: "Aggregates", unit: "brass", price: "4500", gstRate: "5", qtyOnHand: "12", reorderLevel: "2" } },
      { row: 5, values: { name: "PPC Cement", category: "Cement", unit: "bag", price: "380", gstRate: "18", qtyOnHand: "100", reorderLevel: "50" } },
    ]);
  });

  it("needs a name or masterSku column, a non-empty file and at most 2,000 rows", () => {
    expect(readImportCsv("price,stock\n1,2").error).toMatch(/masterSku column or a name column/);
    expect(readImportCsv("").error).toMatch(/empty/);
    expect(readImportCsv("name\n" + "x\n".repeat(2001)).error).toMatch(/up to 2000 rows/);
    expect(readImportCsv('name\n"oops').error).toMatch(/unclosed quote/);
  });
});

describe("value parsing", () => {
  it("reads rupee prices as paise", () => {
    expect(rupeesToPaise("₹1,250.50")).toBe(125050);
    expect(rupeesToPaise("Rs. 410")).toBe(41000);
    expect(rupeesToPaise("")).toBeUndefined();
    expect(rupeesToPaise("abc")).toBeNaN();
    expect(rupeesToPaise("-5")).toBeNaN();
  });

  it("maps the unit names people type to the app's units", () => {
    expect(normalizeUnit("Bag")).toBe("bags");
    expect(normalizeUnit("nos")).toBe("pieces");
    expect(normalizeUnit("Ltr")).toBe("liters");
    expect(normalizeUnit("sq ft")).toBe("sqft");
    expect(normalizeUnit("MT")).toBe("tons");
    expect(normalizeUnit("cubic feet")).toBe("cubic feet");
    expect(normalizeUnit("handful")).toBeNull();
  });
});

describe("toCsv", () => {
  it("quotes where needed and reads back the same", () => {
    const rows = [["name", "size"], ['Pipe 1/2" (3 m)', "a, b"], ["line\nbreak", ""]];
    const text = toCsv(rows);
    expect(text.startsWith("﻿")).toBe(true);
    expect(parseCsvRows(text)).toEqual(rows);
  });

  it("never lets a spreadsheet run a cell as a formula", () => {
    const [[a, b, c, d]] = parseCsvRows(toCsv([["=HYPERLINK(\"x\")", "+1+2", "@SUM(A1)", "-5"]]));
    expect([a, b, c]).toEqual(["'=HYPERLINK(\"x\")", "'+1+2", "'@SUM(A1)"]);
    expect(d).toBe("-5"); // a plain number stays a number
  });
});
