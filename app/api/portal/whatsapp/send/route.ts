import { NextRequest } from "next/server";
import { authErrorResponse } from "@/lib/auth/session";
import { readJson, withBuilding } from "@/lib/services/portalBuildings";
import { HubError, UUID, getWhatsAppSession, hubRequest, parseRecipients } from "@/lib/services/waHub";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";
import { MAX_CAPTION, MAX_MESSAGE } from "@/lib/utils/flats";

// POST /api/portal/whatsapp/send
//   { requestId, buildingId, unitIds, message, imageUrl?, recipients: [{ name?, phone }] }
// Hands the message to WA Hub, which sends it in the background. requestId is made
// once by the screen, so retrying after a lost connection never sends twice.

export const POST = async (req: NextRequest) => {
  try {
    await getWhatsAppSession(req);
  } catch (error) {
    return authErrorResponse(error);
  }
  const body = await readJson(req);

  return withBuilding(req, body.buildingId, "send on WhatsApp", async ({ session, building, project }) => {
    if (typeof body.requestId !== "string" || !UUID.test(body.requestId)) return errorResponse("requestId is required", 400);

    const wanted = new Set((Array.isArray(body.unitIds) ? body.unitIds : []).map(String));
    const units: any[] = building.floors.flatMap((f: any) => f.units.filter((u: any) => wanted.has(String(u._id))));
    if (!units.length || units.length !== wanted.size) return errorResponse("Choose the flats to send", 400);

    // Only photos already on this project can be sent
    const imageUrl = body.imageUrl || null;
    const photos = [...units.flatMap((u) => [...(u.images ?? [])]), ...(building.images ?? []), ...(project.images ?? [])];
    if (imageUrl && (!photos.includes(imageUrl) || !String(imageUrl).startsWith("https://"))) {
      return errorResponse("Choose one of this project's photos", 400);
    }

    const message = typeof body.message === "string" ? body.message.trim() : "";
    const limit = imageUrl ? MAX_CAPTION : MAX_MESSAGE;
    if (!message) return errorResponse("Write a message", 400);
    if (message.length > limit) return errorResponse(`The message must be at most ${limit} characters${imageUrl ? " with a photo" : ""}`, 400);

    const parsed = parseRecipients(body.recipients);
    if (!parsed.ok) return errorResponse(parsed.error, 400);
    const recipients = parsed.data;

    const label = units.length === 1 ? `Flat ${units[0].unitNumber}` : `${units.length} flats`;
    try {
      const result = await hubRequest<{ id: string; total: number }>("/campaigns", {
        method: "POST",
        body: {
          requestId: body.requestId,
          clientId: session.clientId,
          name: `${label}, ${building.name}, ${project.name}`,
          text: message,
          imageUrl,
          // "Hi there," reads better than "Hi ," when a name is missing
          recipients: recipients.map((r) => ({ ...r, vars: { name: r.name || "there" } })),
        },
      });
      logger.info("WhatsApp send started", { clientId: session.clientId, campaignId: result.id, recipients: recipients.length });
      return successResponse(result, "Sending started", 201);
    } catch (error) {
      if (error instanceof HubError) return errorResponse(error.message, error.status);
      throw error;
    }
  });
};
