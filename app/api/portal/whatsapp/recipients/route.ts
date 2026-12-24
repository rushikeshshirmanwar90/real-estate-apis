import { NextRequest } from "next/server";
import { Types } from "mongoose";
import connect from "@/lib/db";
import { authErrorResponse } from "@/lib/auth/session";
import { Building } from "@/lib/models/Building";
import { LeadEnquiry } from "@/lib/models/LeadEnquiry";
import * as LeadModels from "@/lib/models/Leads";
import { Projects } from "@/lib/models/Project";
import { Customer } from "@/lib/models/users/Customer";
import { normalizePhone } from "@/lib/services/customerLinks";
import { getWhatsAppSession } from "@/lib/services/waHub";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

// GET /api/portal/whatsapp/recipients
// People this company already knows: leads (not those who said no), customers, and buyers written on its flats.

interface Person {
  name: string;
  phone: string;
  group: "lead" | "buyer";
  detail: string;
}

export const GET = async (req: NextRequest) => {
  let session;
  try {
    session = await getWhatsAppSession(req);
  } catch (error) {
    return authErrorResponse(error);
  }
  try {
    await connect();
    const { clientId } = session;
    const projects = (await Projects.find({ clientId: new Types.ObjectId(clientId) }).select("_id").lean()) as any[];
    const [customers, buildings, leads, enquiries] = (await Promise.all([
      Customer.find({ clientId }).select("firstName lastName phoneNumber").sort({ _id: -1 }).limit(2000).lean(),
      Building.find({ projectId: { $in: projects.map((p) => p._id) } }).select("name floors.units.unitNumber floors.units.customerInfo").lean(),
      (LeadModels as any).Lead.find({ clientId }).sort({ _id: -1 }).limit(2000).lean(),
      LeadEnquiry.find({ clientId, phone: { $ne: "" }, status: { $ne: "Not interested" } }).select("name phone status answers").sort({ lastAt: -1 }).limit(2000).lean(),
    ])) as any[][];

    const people = new Map<string, Person>();
    const add = (group: Person["group"], name: unknown, phone: unknown, detail: string) => {
      const key = normalizePhone(phone);
      if (key.length < 8 || people.has(key)) return;
      people.set(key, { group, name: String(name ?? "").trim(), phone: String(phone).trim(), detail });
    };
    for (const b of buildings)
      for (const f of b.floors ?? [])
        for (const u of f.units ?? []) if (u.customerInfo?.phone) add("buyer", u.customerInfo.name, u.customerInfo.phone, `${b.name}, ${u.unitNumber}`);
    for (const c of customers) add("buyer", `${c.firstName} ${c.lastName}`, c.phoneNumber, "Customer");
    for (const l of enquiries) add("lead", l.name, l.phone, [l.answers?.type, l.status].filter((x) => x && x !== "Any").join(", "));
    for (const l of leads) add("lead", l.userDetails?.name, l.userDetails?.phoneNumber, l.projectName ?? "Lead");

    return successResponse([...people.values()]);
  } catch (error) {
    logger.error("GET /portal/whatsapp/recipients error", error);
    return errorResponse("Failed to load your contacts", 500);
  }
};
