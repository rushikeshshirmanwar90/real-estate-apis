import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { invalidIdError, readJsonObject, requireVendor } from "@/lib/auth/vendorSession";
import { cleanText } from "@/lib/services/vendorInput";
import { MAX_QTY, toNumber, toProductJson } from "@/lib/services/vendorProductInput";
import { changeOnHand, roundQty } from "@/lib/services/vendorStock";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

/**
 * POST /api/vendor/stock/adjust (Xsite-Vendor-Plan.md, step 10)
 * Body: { productId, type: "inward" | "adjust", qty, note? }
 *   inward  goods came in; qty more than 0
 *   adjust  a correction (count, damage, loss); qty is the change, + or −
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

  try {
    await connect();
    const result = await changeOnHand({
      vendorId: session.vendorId,
      productId,
      type,
      qty,
      note,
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

    return successResponse({ product: toProductJson(result.product), movementId: result.movementId }, "Stock updated");
  } catch (error) {
    logger.error("POST /api/vendor/stock/adjust error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to update stock", 500, error);
  }
}
