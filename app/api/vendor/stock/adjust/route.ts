import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { requireVendor } from "@/lib/auth/vendor";
import { VendorProduct } from "@/lib/models/Xsite/VendorProduct";
import { cleanText, fieldErrorResponse } from "@/lib/services/vendorInput";
import { toProductRow } from "@/lib/services/vendorProducts";
import { roundQty } from "@/lib/services/vendorStock";
import { applyStockChange } from "@/lib/services/vendorStockService";
import { toMovementRow } from "@/lib/services/vendorMovements";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";
import { isValidObjectId } from "@/lib/utils/validation";

/**
 * POST /api/vendor/stock/adjust  (Xsite-Vendor-Plan.md step 10)
 *
 *   Goods in:          { productId, type: "inward", qty, note? }
 *   Correction:        { productId, type: "adjust", qty, direction: "up" | "down", note? }
 *                      (or a negative qty for down)
 *   Stock take:        { productId, type: "adjust", countedQty, note? }
 *                      sets stock to what was counted; refused if stock changed meanwhile
 *
 * Updates the quantity and status and records the movement together. Refuses
 * anything that would take stock below zero or below what open orders have
 * reserved (409, with how much is free).
 */
const MAX_QTY = 10_000_000;

const toNumber = (v: unknown): number | null => {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};

export async function POST(req: NextRequest) {
  const session = await requireVendor(req);
  if (session instanceof Response) return session;

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return errorResponse("Invalid request body", 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return errorResponse("Invalid request body", 400);

  const productId = typeof body.productId === "string" ? body.productId : "";
  if (!isValidObjectId(productId)) return fieldErrorResponse("productId", "Choose a product", 400);
  const type = body.type;
  if (type !== "inward" && type !== "adjust") return fieldErrorResponse("type", 'type must be "inward" (goods in) or "adjust" (correction)');
  const note = cleanText(body.note, 300) || undefined;

  let qty: number;
  let direction: "up" | "down" | undefined;
  let expectOnHand: number | undefined;

  if (type === "adjust" && body.countedQty !== undefined) {
    // Stock take: work out the correction from what was counted
    const counted = toNumber(body.countedQty);
    if (counted === null || counted < 0 || counted > MAX_QTY) return fieldErrorResponse("countedQty", "Enter the quantity you counted (0 or more)");
    await connect();
    const current = (await VendorProduct.findOne({ _id: productId, vendorId: session.vendorId, isActive: true })
      .select("qtyOnHand unit")
      .lean()) as { qtyOnHand?: number; unit?: string } | null;
    if (!current) return errorResponse("Product not found", 404);
    const onHand = current.qtyOnHand ?? 0;
    const delta = roundQty(counted - onHand);
    if (delta === 0) return fieldErrorResponse("countedQty", `Stock already shows ${onHand} ${current.unit ?? ""}`.trim());
    qty = Math.abs(delta);
    direction = delta > 0 ? "up" : "down";
    expectOnHand = onHand;
  } else {
    const n = toNumber(body.qty);
    if (n === null || n === 0 || Math.abs(n) > MAX_QTY) return fieldErrorResponse("qty", "Enter a quantity more than 0");
    if (type === "inward") {
      if (n < 0) return fieldErrorResponse("qty", "Goods in must be more than 0. Use a correction to reduce stock.");
      qty = n;
    } else {
      if (body.direction !== undefined && body.direction !== "up" && body.direction !== "down") {
        return fieldErrorResponse("direction", 'direction must be "up" or "down"');
      }
      direction = (body.direction as "up" | "down" | undefined) ?? (n < 0 ? "down" : "up");
      qty = Math.abs(n);
    }
  }

  try {
    const result = await applyStockChange({
      vendorId: session.vendorId,
      productId,
      type,
      qty,
      direction,
      note,
      byUserId: session.loginUserId,
      expectOnHand,
    });
    if (!result.ok) return fieldErrorResponse(result.status === 409 ? "qty" : "productId", result.message, result.status);

    const product = toProductRow(result.product);
    logger.info("Vendor stock changed", {
      vendorId: session.vendorId,
      productId,
      type,
      onHandChange: result.movement.onHandChange,
      balanceAfter: result.movement.balanceAfter,
    });
    const verb = type === "inward" ? "added" : result.movement.onHandChange > 0 ? "increased by" : "reduced by";
    return successResponse(
      { product, movement: toMovementRow(result.movement) },
      `${product.name}: ${verb === "added" ? `${qty} ${product.unit} added` : `stock ${verb} ${qty} ${product.unit}`}. Now ${product.qtyOnHand} ${product.unit}.`
    );
  } catch (error) {
    logger.error("POST /api/vendor/stock/adjust error", { productId, error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to update the stock", 500, error);
  }
}
