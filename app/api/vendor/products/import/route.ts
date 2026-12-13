import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { requireVendor } from "@/lib/auth/vendorSession";
import { IMPORT_COLUMNS, importCatalogCsv, MAX_IMPORT_BYTES } from "@/lib/services/vendorCatalogImport";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

/**
 * POST /api/vendor/products/import (Xsite-Vendor-Plan.md step 11)
 * Loads the vendor's catalogue from a CSV. Send it as multipart/form-data with a
 * "file" field (the app), or as the raw body with Content-Type text/csv.
 *
 * Columns (header row required; any order; blank cells leave saved values alone):
 *   masterSku, name, category, subcategory, brand, grade, size, unit,
 *   price (rupees), gstRate, inclGst, hsn, qtyOnHand, reorderLevel, searchTokens
 * A row with a known masterSku needs nothing else; the master list fills it in.
 * Rows are matched by masterSku, or by name + unit for the vendor's own items, so
 * importing the same file again updates instead of adding duplicates.
 *
 * Returns { added, updated, stockChanged, errors: [{ row, message }], errorCount }.
 *
 * GET returns an empty template with the column names.
 */

export async function GET(req: NextRequest) {
  const session = await requireVendor(req);
  if (session instanceof Response) return session;
  const example = "CEM-OPC-53-GRADE-CEMENT-50-KG,,,,,,,,380,,,,120,20,";
  return new Response(`${IMPORT_COLUMNS.join(",")}\n${example}\n`, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": 'attachment; filename="xsite-products-template.csv"',
    },
  });
}

const readCsvText = async (req: NextRequest): Promise<string | Response> => {
  const type = (req.headers.get("content-type") || "").toLowerCase();

  if (type.includes("multipart/form-data")) {
    const form = await req.formData();
    const file = form.get("file");
    if (!file || typeof file === "string") return errorResponse("A 'file' field with the CSV is required", 400);
    if (file.size > MAX_IMPORT_BYTES) return errorResponse("The file is larger than 2 MB. Split it into smaller files.", 413);
    const name = (file.name || "").toLowerCase();
    if (name && !name.endsWith(".csv") && !name.endsWith(".txt")) {
      return errorResponse("Choose a .csv file. In Excel, use Save As → CSV.", 415);
    }
    return await file.text();
  }

  if (type.includes("text/csv") || type.includes("text/plain")) {
    const text = await req.text();
    if (text.length > MAX_IMPORT_BYTES) return errorResponse("The file is larger than 2 MB. Split it into smaller files.", 413);
    return text;
  }

  return errorResponse("Send the CSV as multipart/form-data (field 'file') or as text/csv", 415);
};

export async function POST(req: NextRequest) {
  const session = await requireVendor(req);
  if (session instanceof Response) return session;

  try {
    const text = await readCsvText(req);
    if (text instanceof Response) return text;
    if (!text.trim()) return errorResponse("The file is empty.", 400);

    await connect();
    const result = await importCatalogCsv({ vendorId: session.vendorId, text, byUserId: session.loginUserId });
    if (!result.ok) return errorResponse(result.message, 400);

    const { ok: _ok, ...summary } = result;
    void _ok;
    logger.info("Vendor catalogue imported", {
      vendorId: session.vendorId,
      added: summary.added,
      updated: summary.updated,
      stockChanged: summary.stockChanged,
      errors: summary.errorCount,
    });
    const message =
      summary.errorCount > 0
        ? `Imported with ${summary.errorCount} line${summary.errorCount === 1 ? "" : "s"} skipped`
        : "Import finished";
    return successResponse(summary, message);
  } catch (error) {
    logger.error("POST /api/vendor/products/import error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to import the file", 500, error);
  }
}
