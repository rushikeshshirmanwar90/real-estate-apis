import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { authStatus } from "@/lib/auth";
import { requireCustomer } from "@/lib/auth/customer";
import { Customer } from "@/lib/models/users/Customer";
import { Client } from "@/lib/models/super-admin/Client";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";
import { buildCustomerQrData } from "@/lib/services/customerLinks";

// GET /api/customer/me - the signed-in customer's own profile.
// Used by the xsite app after login (functions/login.ts getUser) and on refresh.
// Shape matches what the app stores as "user": _id, email, names, phone, clientId, userType.
export const GET = async (req: NextRequest) => {
  let customerId: string;
  try {
    const session = await requireCustomer(req);
    customerId = session.customerId;
  } catch (error) {
    return errorResponse(error instanceof Error ? error.message : "Unauthorized", authStatus(error));
  }

  try {
    await connect();

    const customer = (await Customer.findById(customerId)
      .select("firstName lastName email phoneNumber clientId verified myFlats myHouses qrCodeData createdAt")
      .lean()) as any;

    if (!customer) {
      return errorResponse("Customer account not found. Please contact your builder.", 404);
    }

    // The QR the builder scans to add this customer (same format as the real-estate-app);
    // made once and kept, so the printed/screenshotted code stays valid
    let qrCodeData: string | null = customer.qrCodeData || null;
    if (!qrCodeData && customer.phoneNumber) {
      qrCodeData = buildCustomerQrData(String(customer._id), customer.phoneNumber);
      await Customer.updateOne({ _id: customer._id }, { $set: { qrCodeData } });
    }

    // Builder contact for the Profile tab (the same details /me/project already shows)
    let builderName: string | null = null;
    let builderPhone: string | null = null;
    let builderEmail: string | null = null;
    if (customer.clientId) {
      const client = (await Client.findById(customer.clientId).select("name phoneNumber email").lean()) as any;
      builderName = client?.name ?? null;
      builderPhone = client?.phoneNumber ? String(client.phoneNumber) : null;
      builderEmail = client?.email ?? null;
    }

    return successResponse(
      {
        _id: String(customer._id),
        firstName: customer.firstName,
        lastName: customer.lastName,
        email: customer.email,
        phoneNumber: customer.phoneNumber,
        clientId: customer.clientId ? String(customer.clientId) : null,
        builderName,
        builderPhone,
        builderEmail,
        userType: "customer",
        verified: Boolean(customer.verified),
        flatsCount: Array.isArray(customer.myFlats) ? customer.myFlats.length : 0,
        // myHouses is added with row-house ownership (plan step 3); 0 until then
        housesCount: Array.isArray(customer.myHouses) ? customer.myHouses.length : 0,
        qrCodeData,
        createdAt: customer.createdAt,
      },
      "Customer profile"
    );
  } catch (error: unknown) {
    logger.error("GET /api/customer/me error", {
      error: error instanceof Error ? error.message : String(error),
    });
    return errorResponse("Failed to load your profile", 500, error);
  }
};
