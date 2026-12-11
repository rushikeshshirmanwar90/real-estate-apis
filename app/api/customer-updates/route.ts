import { NextRequest } from "next/server";
import connect from "@/lib/db";
import { checkValidClient, authStatus, type Session } from "@/lib/auth";
import { docAccessError } from "@/lib/auth/session";
import { CustomerUpdate } from "@/lib/models/Xsite/CustomerUpdate";
import {
  canDeleteUpdate,
  loadSectionContext,
  senderError,
  senderIdentity,
  toStaffUpdate,
} from "@/lib/services/customerUpdates";
import { logActivity } from "@/lib/utils/activity-logger";
import { PushNotificationService } from "@/lib/services/pushNotificationService";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { isValidObjectId } from "@/lib/utils/validation";
import { logger } from "@/lib/utils/logger";

// /api/customer-updates — "Update to Customer" (customerlogin.md §3.4), for the builder's team.
//   POST   { sectionId, audience: 'section'|'unit', unitId?, title, message?, images[1–10], phaseName? }
//   GET    ?sectionId=[&page=]   what was sent for a building/house, newest first
//   DELETE ?id=                  retract an update (the person who sent it, or the owner/admin)
// Customers read their updates through /api/customer/me/updates instead.

const MAX_IMAGES = 10;
const PAGE_SIZE = 20;

const authenticate = async (req: NextRequest): Promise<{ session: Session } | { error: Response }> => {
  try {
    const session = await checkValidClient(req, ["user", "superadmin"]);
    const denied = senderError(session);
    return denied ? { error: denied } : { session };
  } catch (error) {
    return { error: errorResponse(error instanceof Error ? error.message : "Unauthorized", authStatus(error)) };
  }
};

const cleanImages = (raw: unknown) => {
  if (!Array.isArray(raw)) return null;
  const images = raw
    .map((i: any) => (typeof i === "string" ? { url: i } : i))
    .filter((i: any) => i && typeof i.url === "string" && /^https:\/\//i.test(i.url.trim()))
    .map((i: any) => ({
      url: i.url.trim(),
      publicId: typeof i.publicId === "string" ? i.publicId : undefined,
      width: Number.isFinite(i.width) ? Number(i.width) : undefined,
      height: Number.isFinite(i.height) ? Number(i.height) : undefined,
    }));
  return images.length === raw.length ? images : null;
};

export const POST = async (req: NextRequest) => {
  const auth = await authenticate(req);
  if ("error" in auth) return auth.error;
  const { session } = auth;

  let body: any;
  try {
    body = await req.json();
  } catch {
    return errorResponse("Invalid request body", 400);
  }

  try {
    await connect();
    const loaded = await loadSectionContext(session, body?.sectionId ? String(body.sectionId) : null);
    if ("error" in loaded) return loaded.error;
    const { ctx } = loaded;

    // ---- validate ----
    const title = typeof body.title === "string" ? body.title.trim() : "";
    const message = typeof body.message === "string" ? body.message.trim() : "";
    const phaseName = typeof body.phaseName === "string" ? body.phaseName.trim() : "";
    const images = cleanImages(body.images);
    if (!title) return errorResponse("Add a title for the update.", 400);
    if (title.length > 120) return errorResponse("Keep the title under 120 characters.", 400);
    if (message.length > 2000) return errorResponse("Keep the message under 2000 characters.", 400);
    if (!images) return errorResponse("Some photos didn't upload properly. Remove them and add them again.", 400);
    if (images.length < 1) return errorResponse("Add at least one photo.", 400);
    if (images.length > MAX_IMAGES) return errorResponse(`You can send up to ${MAX_IMAGES} photos at a time.`, 400);

    const audience = ctx.kind === "house" ? "section" : body.audience === "unit" ? "unit" : "section";

    // ---- recipients, fixed now (plan rule 4) ----
    let recipients = ctx.owners;
    let unit: (typeof ctx.owners)[number] | null = null;
    if (audience === "unit") {
      const unitId = body.unitId ? String(body.unitId) : "";
      if (!isValidObjectId(unitId)) return errorResponse("Choose which flat to send this to.", 400);
      const exists = (ctx.building.floors || []).some((f: any) => (f.units || []).some((u: any) => String(u._id) === unitId));
      if (!exists) return errorResponse("Flat not found in this building", 404);
      unit = ctx.owners.find((o) => o.unitId === unitId) || null;
      if (!unit) return errorResponse("This flat has no customer linked yet. Link the buyer first.", 400);
      recipients = [unit];
    }
    if (recipients.length === 0) {
      return errorResponse(
        ctx.kind === "house"
          ? "This house has no customer linked yet. Link the buyer first."
          : "No flat in this building has a customer linked yet. Link a buyer first.",
        400,
      );
    }
    const recipientIds = [...new Set(recipients.map((r) => r.customerId))];

    const sender = await senderIdentity(session);
    const doc = await CustomerUpdate.create({
      clientId: ctx.clientId,
      projectId: ctx.project._id,
      projectName: ctx.project.name || "",
      sectionId: ctx.building._id,
      sectionName: ctx.sectionName,
      sectionKind: ctx.kind,
      audience,
      unitId: unit?.unitId || undefined,
      unitNumber: unit?.unitNumber || undefined,
      floorId: unit?.floorId || undefined,
      recipientCustomerIds: recipientIds,
      title,
      message,
      images,
      phaseName: phaseName || undefined,
      postedBy: { loginUserId: sender.loginUserId, userId: sender.userId, name: sender.name, role: sender.role },
    });

    const toWhom = unit
      ? `${unit.name} (Flat ${unit.unitNumber})`
      : ctx.kind === "house"
        ? recipients[0].name
        : `${recipientIds.length} owner${recipientIds.length === 1 ? "" : "s"} of ${ctx.sectionName}`;

    // Shows up in the existing activity feeds; never blocks the send
    await logActivity({
      user: { userId: sender.userId || sender.loginUserId, fullName: sender.name, email: sender.email || undefined },
      clientId: ctx.clientId,
      projectId: String(ctx.project._id),
      projectName: ctx.project.name,
      sectionId: String(ctx.building._id),
      sectionName: ctx.sectionName,
      activityType: "other",
      category: "section",
      action: "create",
      description: `Sent customer update "${title}" to ${toWhom}`,
      metadata: { customerUpdateId: String(doc._id), audience, photos: images.length },
    });

    // Push to the buyers' phones (step 9). Not awaited: a slow or failing push never blocks the send.
    // propertyId lets the app open the right home; left out for building-wide updates, where each
    // buyer may own a different flat (the app opens the Updates tab instead).
    const propertyId = unit?.unitId || (ctx.kind === "house" ? String(ctx.building._id) : undefined);
    const pushTitle = unit ? `Update for your flat ${unit.unitNumber}` : `New update: ${ctx.sectionName}`;
    void PushNotificationService.sendToUsers(recipientIds, pushTitle, title, {
      type: "customer_update",
      updateId: String(doc._id),
      sectionId: String(ctx.building._id),
      ...(propertyId ? { propertyId } : {}),
    }).catch((e) => logger.warn("Customer update push failed", { error: e instanceof Error ? e.message : String(e) }));

    const names = new Map(recipients.map((r) => [r.customerId, r.name]));
    return successResponse({ update: toStaffUpdate(doc.toObject(), names, session), sentTo: toWhom }, `Sent to ${toWhom}`, 201);
  } catch (error: unknown) {
    logger.error("POST /api/customer-updates error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to send the update", 500, error);
  }
};

export const GET = async (req: NextRequest) => {
  const auth = await authenticate(req);
  if ("error" in auth) return auth.error;

  try {
    await connect();
    const params = new URL(req.url).searchParams;
    const loaded = await loadSectionContext(auth.session, params.get("sectionId"));
    if ("error" in loaded) return loaded.error;
    const { ctx } = loaded;

    const page = Math.max(1, parseInt(params.get("page") || "1", 10) || 1);
    const filter = { sectionId: ctx.building._id };
    const [items, total] = await Promise.all([
      CustomerUpdate.find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * PAGE_SIZE)
        .limit(PAGE_SIZE)
        .lean() as Promise<any[]>,
      CustomerUpdate.countDocuments(filter),
    ]);

    // Names of current owners; a past recipient who no longer owns here is just counted
    const names = new Map(ctx.owners.map((o) => [o.customerId, o.name]));
    return successResponse(
      {
        items: items.map((u) => toStaffUpdate(u, names, auth.session)),
        page,
        hasMore: page * PAGE_SIZE < total,
        total,
      },
      `${total} update(s)`,
    );
  } catch (error: unknown) {
    logger.error("GET /api/customer-updates error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to load updates", 500, error);
  }
};

export const DELETE = async (req: NextRequest) => {
  const auth = await authenticate(req);
  if ("error" in auth) return auth.error;
  const { session } = auth;

  try {
    const id = new URL(req.url).searchParams.get("id");
    if (!id || !isValidObjectId(id)) return errorResponse("A valid id is required", 400);

    await connect();
    const update = (await CustomerUpdate.findById(id).lean()) as any;
    if (!update) return errorResponse("Update not found", 404);

    const accessError = await docAccessError(session, update);
    if (accessError) return accessError;

    if (!canDeleteUpdate(session, update)) {
      return errorResponse("Only the person who sent this update, or the owner, can delete it.", 403);
    }

    await CustomerUpdate.deleteOne({ _id: update._id });
    return successResponse({ _id: id }, "Update deleted. Customers won't see it any more.");
  } catch (error: unknown) {
    logger.error("DELETE /api/customer-updates error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to delete the update", 500, error);
  }
};
