import { NextRequest, NextResponse } from "next/server";
import { requireVendor } from "@/lib/auth/vendor";
import {
  applyImport,
  IMPORT_COLUMNS,
  MAX_IMPORT_ROWS,
  planImport,
  publicRow,
  readImportCsv,
  summarize,
} from "@/lib/services/vendorImport";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { toCsv } from "@/lib/utils/csv";
import { logger } from "@/lib/utils/logger";

/**
 * Spreadsheet import of the shop's products (Xsite-Vendor-Plan.md step 11).
 *
 * GET  /api/vendor/products/import            the template CSV to fill in
 * POST /api/vendor/products/import            multipart: file=<.csv>, dryRun=true|false
 *      (or a text/csv body with ?dryRun=1)
 *
 * dryRun=true is the preview: what each row would do (add / update / unchanged /
 * error with the row number), and nothing changes. Without it the import is
 * applied: rows with problems are skipped, the rest go through. Rows are matched
 * to the catalogue by masterSku, or by name like a typed product (unknown products
 * join the catalogue). Price is in rupees; qtyOnHand is the stock the shop has now.
 */
const MAX_BYTES = 2 * 1024 * 1024;

export async function GET(req: NextRequest) {
  const session = await requireVendor(req);
  if (session instanceof Response) return session;

  const csv = toCsv([
    [...IMPORT_COLUMNS],
    // A catalogue product: only masterSku and the shop's own numbers matter
    ["CEM-ULTRATECH-OPC-53-CEMENT-50-KG", "UltraTech OPC 53 Cement (50 kg)", "Cement", "Grey cement", "UltraTech", "OPC 53", "50 kg", "bags", "410", "18", "200", "50", ""],
    // A product not in the catalogue: name, category and unit are needed
    ["", "Local Red Bricks", "Bricks & Blocks", "Clay bricks", "", "", "9 inch", "pieces", "8", "12", "5000", "1000", "6901"],
  ]);
  return new NextResponse(csv, {
    status: 200,
    headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="xsite-products-template.csv"' },
  });
}

export async function POST(req: NextRequest) {
  const session = await requireVendor(req);
  if (session instanceof Response) return session;

  let text: string;
  let dryRun = ["1", "true"].includes(new URL(req.url).searchParams.get("dryRun") ?? "");
  try {
    const type = req.headers.get("content-type") || "";
    if (type.includes("multipart/form-data")) {
      const form = await req.formData();
      const file = form.get("file");
      if (!file || typeof file === "string") return errorResponse("Attach the spreadsheet as a 'file' field", 400);
      if (/\.(xlsx|xls|ods|numbers)$/i.test(file.name || "")) {
        return errorResponse("Save the sheet as CSV first (File → Save as → CSV) and upload that", 415);
      }
      if (file.size > MAX_BYTES) return errorResponse("The file is too large. Keep it under 2 MB", 413);
      text = await file.text();
      const flag = form.get("dryRun");
      if (typeof flag === "string") dryRun = flag === "true" || flag === "1";
    } else if (type.includes("text/csv") || type.includes("text/plain")) {
      text = await req.text();
      if (text.length > MAX_BYTES) return errorResponse("The file is too large. Keep it under 2 MB", 413);
    } else {
      return errorResponse("Send the CSV as multipart/form-data (field 'file') or as a text/csv body", 415);
    }
  } catch {
    return errorResponse("Couldn't read the file", 400);
  }

  const read = readImportCsv(text);
  if (read.error) return errorResponse(read.error, 400);
  if (read.rows.length === 0) return errorResponse("The file has no product rows", 400);

  try {
    let plans = await planImport(session.vendorId, read.rows);
    if (!dryRun) plans = await applyImport(session.vendorId, session.loginUserId, plans);

    const summary = summarize(plans);
    const parts = [
      `${summary.add} ${dryRun ? "to add" : "added"}`,
      `${summary.update} ${dryRun ? "to update" : "updated"}`,
      ...(summary.unchanged ? [`${summary.unchanged} unchanged`] : []),
      ...(summary.errors ? [`${summary.errors} with problems${dryRun ? "" : " (skipped)"}`] : []),
    ];
    logger.info(dryRun ? "Vendor import previewed" : "Vendor import applied", { vendorId: session.vendorId, ...summary });
    return successResponse(
      { dryRun, summary, ignoredColumns: read.ignoredColumns, maxRows: MAX_IMPORT_ROWS, rows: plans.map(publicRow) },
      `${dryRun ? "Preview" : "Imported"}: ${parts.join(", ")}`
    );
  } catch (error) {
    logger.error("POST /api/vendor/products/import error", { vendorId: session.vendorId, error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Couldn't import the file. Please try again.", 500, error);
  }
}
