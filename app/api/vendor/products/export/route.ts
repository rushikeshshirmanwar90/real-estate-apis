import { NextRequest, NextResponse } from "next/server";
import connect from "@/lib/db";
import { requireVendor } from "@/lib/auth/vendor";
import { VendorProduct } from "@/lib/models/Xsite/VendorProduct";
import { productsToCsvRows } from "@/lib/services/vendorImport";
import { errorResponse } from "@/lib/utils/api-response";
import { toCsv } from "@/lib/utils/csv";
import { logger } from "@/lib/utils/logger";

/**
 * GET /api/vendor/products/export  (Xsite-Vendor-Plan.md step 11)
 * The shop's products as a CSV in the import format: edit prices or stock in a
 * spreadsheet and import the file back.
 */
export async function GET(req: NextRequest) {
  const session = await requireVendor(req);
  if (session instanceof Response) return session;

  try {
    await connect();
    const products = (await VendorProduct.find({ vendorId: session.vendorId, isActive: true })
      .sort({ category: 1, subcategory: 1, name: 1 })
      .lean()) as unknown as Parameters<typeof productsToCsvRows>[0];
    const date = new Date().toISOString().slice(0, 10);
    return new NextResponse(toCsv(productsToCsvRows(products)), {
      status: 200,
      headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="xsite-products-${date}.csv"` },
    });
  } catch (error) {
    logger.error("GET /api/vendor/products/export error", { vendorId: session.vendorId, error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Couldn't export your products", 500, error);
  }
}
