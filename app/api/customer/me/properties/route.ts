import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { authStatus } from "@/lib/auth";
import { requireCustomer } from "@/lib/auth/customer";
import { getOwnedProperties } from "@/lib/services/customerProperties";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

// GET /api/customer/me/properties[?id=]  (customerlogin.md §3.5)
// The signed-in customer's flats and houses, with their building's progress.
// ?id= (a unitId for a flat, buildingId for a house) returns just that one, or 404.
export const GET = async (req: NextRequest) => {
  let customerId: string;
  try {
    customerId = (await requireCustomer(req)).customerId;
  } catch (error) {
    return errorResponse(error instanceof Error ? error.message : "Unauthorized", authStatus(error));
  }

  try {
    await connect();
    const id = new URL(req.url).searchParams.get("id");
    const properties = await getOwnedProperties(customerId);

    if (id) {
      const property = properties.find((p) => p.id === id);
      if (!property) return errorResponse("This home isn't linked to your account.", 404);
      return successResponse(property, "Property");
    }
    return successResponse(properties, `${properties.length} home(s)`);
  } catch (error: unknown) {
    logger.error("GET /api/customer/me/properties error", {
      error: error instanceof Error ? error.message : String(error),
    });
    return errorResponse("Failed to load your homes", 500, error);
  }
};
