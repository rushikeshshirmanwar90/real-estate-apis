import { NextRequest } from "next/server";
import { Types } from "mongoose";
import { getCompanyManagerSession } from "@/lib/auth/companyOwner";
import { authErrorResponse } from "@/lib/auth/session";
import { findFlats, heatOf } from "@/lib/leads/engine";
import { LEAD_STATUSES, type LeadDetail, type MatchingFlat } from "@/lib/leads/types";
import { LeadEnquiry } from "@/lib/models/LeadEnquiry";
import { loadStock } from "@/lib/services/leadChat";
import { readJson } from "@/lib/services/portalBuildings";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { logger } from "@/lib/utils/logger";

type Params = { params: Promise<{ id: string }> };

const withLead = async (req: NextRequest, { params }: Params, doing: string, run: (filter: { _id: string; clientId: string }) => Promise<Response>) => {
  let session;
  try {
    session = await getCompanyManagerSession(req);
  } catch (error) {
    return authErrorResponse(error);
  }
  try {
    const { id } = await params;
    if (!Types.ObjectId.isValid(id)) return errorResponse("Lead not found", 404);
    return await run({ _id: id, clientId: session.clientId });
  } catch (error) {
    logger.error(`${req.method} /portal/leads/[id] error`, error);
    return errorResponse(`Failed to ${doing}`, 500);
  }
};

const HIDE = "-key -clientId -last -rev -__v -outreachId";
const view = ({ bot, ...lead }: any): LeadDetail => ({ ...lead, botOn: bot.on });

// The lead with its conversation, and the flats for sale now that fit what they asked for
export const GET = (req: NextRequest, ctx: Params) =>
  withLead(req, ctx, "load this lead", async (filter) => {
    const doc = (await LeadEnquiry.findOne(filter).select(HIDE).lean()) as any;
    if (!doc) return errorResponse("Lead not found", 404);
    const knows = !!doc.answers.type || !!doc.answers.budgetAsked;
    const found = knows ? findFlats(await loadStock(filter.clientId), doc.answers) : { flats: [], exact: false };
    const matches: MatchingFlat[] = found.flats.slice(0, 5).map(({ id, buildingId, projectId, projectName, building, number, type, area, price }) => ({ id, buildingId, projectId, projectName, building, number, type, area, price }));
    return successResponse({ lead: view(doc), matches, exact: found.exact });
  });

// PATCH { status?, notes?, name?, botOn?, handled?: true, followUpAt?: "YYYY-MM-DD" | null }
export const PATCH = (req: NextRequest, ctx: Params) =>
  withLead(req, ctx, "save this lead", async (filter) => {
    const body = await readJson(req);
    const set: Record<string, unknown> = {};
    if (body.status !== undefined) {
      if (!LEAD_STATUSES.includes(body.status)) return errorResponse("Choose a valid stage", 400);
      set.status = body.status;
    }
    if (body.notes !== undefined) {
      if (typeof body.notes !== "string" || body.notes.length > 5000) return errorResponse("Notes must be at most 5000 characters", 400);
      set.notes = body.notes;
    }
    if (body.name !== undefined) {
      if (typeof body.name !== "string" || body.name.trim().length > 100) return errorResponse("The name must be at most 100 characters", 400);
      set.name = body.name.trim();
    }
    if (body.followUpAt !== undefined) {
      const date = body.followUpAt === null ? null : /^\d{4}-\d{2}-\d{2}$/.test(body.followUpAt) ? new Date(`${body.followUpAt}T00:00:00+05:30`) : undefined;
      if (date === undefined || (date && Number.isNaN(date.getTime()))) return errorResponse("Choose a valid date", 400);
      set.followUpAt = date;
    }
    if (typeof body.botOn === "boolean") set["bot.on"] = body.botOn;
    if (body.handled === true) set.needsTeam = false;
    if (!Object.keys(set).length) return errorResponse("Nothing to change", 400);

    let doc = (await LeadEnquiry.findOneAndUpdate(filter, { $set: set, $inc: { rev: 1 } }, { new: true }).select(HIDE).lean()) as any;
    if (!doc) return errorResponse("Lead not found", 404);
    if (set.status && heatOf(doc) !== doc.heat) {
      doc = (await LeadEnquiry.findOneAndUpdate(filter, { $set: { heat: heatOf(doc) } }, { new: true }).select(HIDE).lean()) ?? doc;
    }
    return successResponse({ lead: view(doc) });
  });

export const DELETE = (req: NextRequest, ctx: Params) =>
  withLead(req, ctx, "delete this lead", async (filter) => {
    const { deletedCount } = await LeadEnquiry.deleteOne(filter);
    return deletedCount ? successResponse(null, "Lead deleted") : errorResponse("Lead not found", 404);
  });
