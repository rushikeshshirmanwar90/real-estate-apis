import { NextRequest, NextResponse } from "next/server";
import connect from "@/lib/db";
import { invalidIdError, readJsonObject, requireVendor } from "@/lib/auth/vendorSession";
import { GST_RATES } from "@/lib/models/Xsite/VendorProduct";
import { cleanText } from "@/lib/services/vendorInput";
import { MAX_QTY, parsePaise, toNumber, toProductJson } from "@/lib/services/vendorProductInput";
import { changeOnHand, roundQty, updateProductDetails } from "@/lib/services/vendorStock";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

/**
 * POST /api/vendor/stock/adjust (Xsite-Vendor-Plan.md, step 10)
 * Body: { productId, type: "inward" | "adjust", qty, note?, purchasePrice?, sellingPrice?, gstRate? }
 *   inward  goods came in; qty more than 0
 *   adjust  a correction (count, damage, loss); qty is the change, + or −
 *
 * With inward, two optional prices per unit, in paise:
 *   purchasePrice  what the shop paid for this lot: kept on the stock movement and
 *                  as the product's purchase price (only the shop sees it)
 *   sellingPrice   the price builders pay (the product's price). A product with
 *                  stock and a selling price is on sale to builders straight away.
 *   gstRate        GST % on the selling price: one of 0, 5, 12, 18, 28, 40
 *
 * Quantity, status and the StockMovement history change together. A change that
 * would leave less on hand than is reserved for open orders is refused (409).
 */

export async function POST(req: NextRequest) {
  const session = await requireVendor(req);
  if (session instanceof Response) return session;

  const body = await readJsonObject(req);
  if (!body) return errorResponse("Send the change as a JSON object", 400);

  const bad = invalidIdError(body.productId);
  if (bad) return bad;
  const productId = body.productId as string;

  const type = body.type;
  if (type !== "inward" && type !== "adjust") return errorResponse("type must be inward or adjust", 400);

  const raw = toNumber(body.qty);
  const qty = raw === null ? null : roundQty(raw);
  if (qty === null || qty === 0 || Math.abs(qty) > MAX_QTY) {
    return errorResponse("Enter a quantity other than 0.", 400);
  }
  if (type === "inward" && qty < 0) return errorResponse("Stock coming in must be more than 0. Use Adjust to reduce stock.", 400);

  const note = cleanText(body.note, 300) || undefined;

  // Prices come only with stock coming in
  const given = (key: string) => body[key] !== undefined && body[key] !== null && body[key] !== "";
  if (type !== "inward" && (given("purchasePrice") || given("sellingPrice") || given("gstRate"))) {
    return errorResponse("Prices can only be set when adding stock.", 400);
  }
  const purchasePrice = given("purchasePrice") ? parsePaise(body.purchasePrice) : undefined;
  if (purchasePrice === null) {
    return NextResponse.json({ success: false, message: "Enter the purchase price per unit, like 350 or 350.50.", field: "purchasePrice" }, { status: 400 });
  }
  const gstRate = given("gstRate") ? toNumber(body.gstRate) : undefined;
  if (gstRate !== undefined && (gstRate === null || !(GST_RATES as readonly number[]).includes(gstRate))) {
    return NextResponse.json({ success: false, message: `GST must be one of: ${GST_RATES.join(", ")}%.`, field: "gstRate" }, { status: 400 });
  }
  const sellingPrice = given("sellingPrice") ? parsePaise(body.sellingPrice) : undefined;
  if (sellingPrice === null || sellingPrice === 0) {
    return NextResponse.json({ success: false, message: "Enter the selling price per unit, more than 0.", field: "sellingPrice" }, { status: 400 });
  }

  try {
    await connect();
    const result = await changeOnHand({
      vendorId: session.vendorId,
      productId,
      type,
      qty,
      note,
      ...(purchasePrice !== undefined ? { unitCost: purchasePrice } : {}),
      byUserId: session.loginUserId,
    });

    if (!result.ok) {
      if (result.reason === "not_found") return errorResponse("Product not found", 404);
      const free = roundQty(result.qtyOnHand - result.qtyReserved);
      return errorResponse(
        `You can remove at most ${Math.max(0, free)}: ${result.qtyReserved} of the ${result.qtyOnHand} in stock is held for open orders.`,
        409
      );
    }

    let product = result.product;
    if (purchasePrice !== undefined || sellingPrice !== undefined || gstRate !== undefined) {
      const now = new Date();
      const price = {
        ...(sellingPrice !== undefined ? { amount: sellingPrice, asOf: now } : {}),
        ...(gstRate !== undefined && gstRate !== null ? { gstRate } : {}),
      };
      const priced = await updateProductDetails(session.vendorId, productId, {
        ...(purchasePrice !== undefined ? { purchasePrice: { amount: purchasePrice, asOf: now } } : {}),
        ...(Object.keys(price).length ? { price } : {}),
      });
      if (priced) product = priced;
    }
    return successResponse(
      { product: toProductJson(product), movementId: result.movementId },
      sellingPrice !== undefined || gstRate !== undefined ? "Stock and price updated" : "Stock updated"
    );
  } catch (error) {
    logger.error("POST /api/vendor/stock/adjust error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to update stock", 500, error);
  }
}
