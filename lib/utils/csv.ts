// Minimal RFC 4180 CSV reader: quoted fields, "" inside quotes, commas and line
// breaks inside quotes, CRLF or LF line endings, and the byte-order mark Excel adds.
// Used for the materials master list and vendor catalogue imports (plan step 11).

/**
 * Splits CSV text into rows of cells. Blank lines are skipped, unless
 * keepBlankLines is set (an import keeps them so row numbers match the spreadsheet).
 */
export const parseCsvRows = (text: string, options: { keepBlankLines?: boolean } = {}): string[][] => {
  const input = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  const endRow = () => {
    row.push(cell);
    if (options.keepBlankLines || !(row.length === 1 && row[0] === "")) rows.push(row);
    row = [];
    cell = "";
  };

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"' && cell === "") {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && input[i + 1] === "\n") i++;
      endRow();
    } else {
      cell += ch;
    }
  }
  if (inQuotes) throw new Error("CSV has an unclosed quote");
  if (cell !== "" || row.length > 0) endRow();
  return rows;
};

/** Reads CSV with a header row into objects keyed by the (trimmed) header names. */
export const parseCsv = (text: string): { header: string[]; records: Record<string, string>[] } => {
  const [header = [], ...body] = parseCsvRows(text);
  const keys = header.map((h) => h.trim());
  const records = body.map((cells) => {
    const record: Record<string, string> = {};
    keys.forEach((key, i) => {
      record[key] = (cells[i] ?? "").trim();
    });
    return record;
  });
  return { header: keys, records };
};

/**
 * Writes rows as CSV (RFC 4180), with a byte-order mark so Excel reads UTF-8 (₹, names).
 * Text cells starting with = + - @ are prefixed with ' so a spreadsheet never runs
 * them as formulas (product names can come from other shops). Plain numbers are left as they are.
 */
export const toCsv = (rows: (string | number | null | undefined)[][]): string => {
  const cell = (value: string | number | null | undefined) => {
    let s = value === null || value === undefined ? "" : String(value);
    if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return "\uFEFF" + rows.map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";
};
