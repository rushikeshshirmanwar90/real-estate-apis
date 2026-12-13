import { Types } from "mongoose";
import { Vendor } from "@/lib/models/Xsite/Vendor";
import { VendorProduct } from "@/lib/models/Xsite/VendorProduct";
import { PushNotificationService } from "@/lib/services/pushNotificationService";
import { logger } from "@/lib/utils/logger";

// Daily low-stock push to each live shop (Xsite-Vendor-Plan.md step 23):
// "3 items are out of stock and 5 are running low: OPC 53 Cement, TMT 12 mm, …".
// Shops with nothing low or out get nothing. Tapping it opens the Stock tab.

export function lowStockMessage(out: number, low: number, names: string[]): { title: string; body: string } | null {
  if (out + low === 0) return null;
  const parts = [out ? `${out} out of stock` : null, low ? `${low} running low` : null].filter(Boolean).join(" and ");
  const list = names.slice(0, 3).join(", ") + (out + low > 3 ? ", …" : "");
  return { title: "Stock check", body: `${parts}: ${list}. Update your stock so builders see the right status.` };
}

export async function sendLowStockDigests(): Promise<{ shops: number; sent: number }> {
  const vendors = (await Vendor.find({ status: "active" }).select("_id").lean()) as unknown as { _id: Types.ObjectId }[];
  let sent = 0;
  for (const v of vendors) {
    try {
      const rows = (await VendorProduct.find({ vendorId: v._id, isActive: true, status: { $in: ["out", "low"] } })
        .select("name status")
        .sort({ status: -1, updatedAt: -1 })
        .limit(50)
        .lean()) as unknown as { name: string; status: "out" | "low" }[];
      const out = rows.filter((r) => r.status === "out");
      const low = rows.filter((r) => r.status === "low");
      const message = lowStockMessage(out.length, low.length, [...out, ...low].map((r) => r.name));
      if (!message) continue;
      await PushNotificationService.sendToUsers([String(v._id)], message.title, message.body, { category: "vendor_stock", side: "vendor" });
      sent++;
    } catch (error) {
      logger.error("Low-stock push failed", { vendorId: String(v._id), error: String(error) });
    }
  }
  logger.info("Vendor low-stock digests sent", { shops: vendors.length, sent });
  return { shops: vendors.length, sent };
}
