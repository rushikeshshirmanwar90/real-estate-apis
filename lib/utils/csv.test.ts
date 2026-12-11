import { parseCsv, parseCsvRows } from "./csv";

describe("parseCsvRows", () => {
  it("splits plain rows and handles CRLF and LF", () => {
    expect(parseCsvRows("a,b,c\r\n1,2,3\n4,5,6")).toEqual([["a", "b", "c"], ["1", "2", "3"], ["4", "5", "6"]]);
  });

  it("keeps commas, quotes and line breaks inside quoted fields", () => {
    expect(parseCsvRows('name,size\n"Cement, OPC 53","50 ""kg"" bag"\n"two\nlines",x')).toEqual([
      ["name", "size"],
      ["Cement, OPC 53", '50 "kg" bag'],
      ["two\nlines", "x"],
    ]);
  });

  it("drops Excel's byte-order mark and blank lines, keeps empty cells", () => {
    expect(parseCsvRows("﻿a,b\n\n1,\n,2\n")).toEqual([["a", "b"], ["1", ""], ["", "2"]]);
  });

  it("refuses an unclosed quote", () => {
    expect(() => parseCsvRows('a\n"oops')).toThrow(/unclosed quote/);
  });
});

describe("parseCsv", () => {
  it("returns records keyed by the header, trimming cells and filling short rows", () => {
    expect(parseCsv(" sku , qty \nA1, 5 \nB2")).toEqual({
      header: ["sku", "qty"],
      records: [
        { sku: "A1", qty: "5" },
        { sku: "B2", qty: "" },
      ],
    });
  });
});
