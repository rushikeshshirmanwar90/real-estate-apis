import { mirrorContractDeleted, mirrorContractorPayment } from "@/lib/services/money/mirror";
import { ContractRateError, retentionOf } from "@/lib/services/contractRates";
import { contractSummary, settleAdvance, withoutMaterial, hasRates, worksForNewContract, type ContractDoc } from "@/lib/services/contractWork";
import { Bill } from "@/lib/models/Xsite/Bill";
import { notifyContractor, paymentMessage } from "@/lib/services/contractNotify";
import { withRequestId } from "@/lib/services/money/requestLog";
import { addContractorToTeam } from "@/lib/services/staffRequests";
import { Contractor } from "@/lib/models/Xsite/Contractor";
import { projectAccessError, recordAccessError, scopeAccessError } from "@/lib/auth/session";
import { NextRequest, NextResponse } from "next/server";
import connect from "@/lib/db";
import { Projects } from "@/lib/models/Project";
import { checkValidClient, authStatus, type Session } from "@/lib/auth";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { assignStaffToProject, removeStaffFromProject } from "@/lib/utils/staffProjectUtils";
import {
  safeRedisDelCache,
  safeRedisKeysCache
} from "@/lib/utils/redis-helpers";
import { Types, Model, Document, type HydratedDocument } from "mongoose";
import { Partnership } from "@/lib/models/Xsite/Partnership";
import { contractChangeError, contractViewer, isOwnerOrAdmin, namesOnly } from "@/lib/auth/contractorAccess";
import {
  upsertCommitment,
  autoResolveCommitment,
  refreshCommitmentAmountIfActive,
  findActiveCommitments,
  resolveCommitments,
} from "@/lib/services/paymentCommitmentService";
import {
  LedgerResult,
  recordAttributedPayments,
  resolveActor,
  resolvePaymentAttribution,
  voidLedgerForSource,
  type PaymentAttribution,
} from "@/lib/services/partnershipService";

// Type definitions for the models
interface ContractorDocument extends Document {
  _id: any;
  projectId: any;
  sectionId?: string;
  staffId: any;
  contractType: string;
  paymentSchedule: string;
  totalAmount: number;
  workItems?: Array<Record<string, unknown>>;
  usedAmount: number;
  payments: Array<{
    // Assigned by Mongoose once the payment is saved
    _id?: Types.ObjectId;
    amount: number;
    paymentDate: Date;
    paymentType: string;
    notes?: string;
  }>;
  totalPaid: number;
  status: string;
  createdAt: Date;
  updatedAt: Date;
}

interface StaffDocument extends Document {
  _id: any;
  firstName: string;
  lastName: string;
  email: string;
  phoneNumber: string;
  role: string;
  clients: Array<{
    clientId: string;
    clientName: string;
    assignedAt?: Date;
    isContractor?: boolean;
  }>;
  assignedProjects: Array<any>;
  permissions?: string[];
}

/**
 * Saves changes to a contract; a new total is never below what is already paid
 * (payments plan, group A). Checked in the update itself, in paise, so a
 * payment saved at the same moment is counted.
 */
async function setContractTotal(
  ContractorModel: Model<ContractorDocument>,
  id: unknown,
  changes: Record<string, unknown>
): Promise<{ contract: HydratedDocument<ContractorDocument> } | { error: NextResponse }> {
  const toPaise = (v: unknown) => ({ $round: [{ $multiply: [v, 100] }, 0] });
  const total = changes.totalAmount;
  const filter: Record<string, unknown> = { _id: id };
  if (total !== undefined) {
    filter.$expr = { $gte: [toPaise(total), toPaise({ $sum: { $ifNull: ["$payments.amount", []] } })] };
  }
  const saved = await ContractorModel.findOneAndUpdate(filter, { $set: changes }, { new: true, runValidators: true });
  if (saved) return { contract: saved };

  const now = (await ContractorModel.findById(id).select("payments").lean()) as { payments?: { amount?: number }[] } | null;
  if (!now) return { error: errorResponse("Contractor not found", 404) };
  const paid = Math.round((now.payments ?? []).reduce((sum, p) => sum + (Number(p.amount) || 0), 0) * 100) / 100;
  return {
    error: errorResponse(`₹${paid.toLocaleString("en-IN")} is already paid on this contract. The total can't be less than that.`, 400),
  };
}

const OLD_APP_MESSAGE = "This contract has rates for each work. Please update the app to change it.";

/** An old app only knows a lump sum: for a contract without rates, keep its one fixed work in step with the total */
async function syncLegacyWork(ContractorModel: Model<ContractorDocument>, id: unknown) {
  const fresh = (await ContractorModel.findById(id).lean()) as unknown as ContractDoc | null;
  if (!fresh || hasRates(fresh)) return;
  const paise = Math.round((Number(fresh.totalAmount) || 0) * 100);
  const works = (fresh.workItems ?? []).filter((w) => w.isActive !== false);
  const next = works.length === 1
    ? [{ ...works[0], amount: paise, qty: 1, rate: 0 }]
    : paise > 0 ? [{ name: fresh.contractType, unit: "fixed", rate: 0, qty: 1, amount: paise, billedQty: 0, isActive: true, rateHistory: [] }] : [];
  await ContractorModel.updateOne({ _id: id }, { $set: { workItems: next } });
}

const PAYMENT_TYPES = ["daily", "weekly", "monthly", "advance", "final"];
const MAX_NOTES_LENGTH = 1000;

interface NewPayment {
  _id: Types.ObjectId;
  /** rupees */
  amount: number;
  paymentType: string;
  notes: string;
  paymentDate: Date;
}

/** The date and notes of a payment, checked: a payment is saved without the schema's own checks */
function paymentDetails(paymentDate: unknown, notes: unknown): { paymentDate: Date; notes: string } | { error: string } {
  if (notes !== undefined && notes !== null && typeof notes !== "string") return { error: "Notes must be text" };
  const cleanNotes = typeof notes === "string" ? notes.trim() : "";
  if (cleanNotes.length > MAX_NOTES_LENGTH) return { error: `Notes can be at most ${MAX_NOTES_LENGTH} characters` };
  if (paymentDate === undefined || paymentDate === null || paymentDate === "") return { paymentDate: new Date(), notes: cleanNotes };
  const parsed = typeof paymentDate === "string" || typeof paymentDate === "number" ? new Date(paymentDate) : new Date(NaN);
  return Number.isNaN(parsed.getTime()) ? { error: "paymentDate must be a valid date" } : { paymentDate: parsed, notes: cleanNotes };
}

/** After a payment is saved on a contract: the money records, the contractor's message and the partner account */
async function afterPayment(input: {
  contractor: ContractorDocument;
  payment: NewPayment;
  attribution: PaymentAttribution | null;
  session: Session;
  req: NextRequest;
  data: Record<string, unknown>;
}): Promise<LedgerResult> {
  const { contractor, payment, attribution, req, data } = input;
  const userId = (input.session as { loginUserId?: string }).loginUserId;
  await mirrorContractorPayment({
    projectId: contractor.projectId,
    staffId: contractor.staffId,
    contractId: contractor._id,
    paymentId: payment._id,
    amount: payment.amount,
    date: payment.paymentDate,
    note: payment.notes,
    advance: payment.paymentType === "advance",
    userId,
  });
  try {
    await settleAdvance({ contractId: contractor._id, by: userId });
  } catch (error) {
    console.error("Using the advance on the bills due failed (the payment is saved):", error);
  }

  void notifyContractor({ projectId: contractor.projectId, staffId: contractor.staffId, title: "Payment recorded", body: paymentMessage(payment.amount) });

  if (!attribution) return { status: "skipped", count: 0 };
  const staffModule = await import("@/lib/models/users/Staff");
  const StaffModel = staffModule.Staff as Model<StaffDocument>;
  const staffDoc = await StaffModel.findById(contractor.staffId).select("firstName lastName");
  const staffName = staffDoc ? `${staffDoc.firstName} ${staffDoc.lastName}`.trim() : "Contractor";
  return recordAttributedPayments(
    attribution,
    [{
      category: "contractor",
      amount: payment.amount,
      // Deleting the contract voids every payment made on it
      sourceIds: [contractor._id, payment._id],
      label: `${staffName} — ${contractor.contractType}`,
      description: payment.notes || `${payment.paymentType.charAt(0).toUpperCase()}${payment.paymentType.slice(1)} payment`,
      date: payment.paymentDate,
    }],
    resolveActor(req, data)
  );
}

// Helper function to validate MongoDB ObjectId
const isValidObjectId = (id: string): boolean => {
  return Types.ObjectId.isValid(id);
};

// GET - Retrieve contractors for a project, optionally filtered by staffId
export const GET = async (req: NextRequest) => {
  let session: Session;
  try {
    session = await checkValidClient(req, ["user", "superadmin"]);
  } catch (error) {
    return NextResponse.json(
      { success: false, message: error instanceof Error ? error.message : "Unauthorized" },
      { status: authStatus(error) }
    );
  }

  try {
    await connect();
    const { searchParams } = new URL(req.url);
    const projectId = searchParams.get("projectId");
    const staffId = searchParams.get("staffId");
    const clientId = searchParams.get("clientId");
    const denied = await scopeAccessError(session, { clientId, projectId });
    if (denied) return denied;

    let query: any = {};

    if (projectId) {
      if (!isValidObjectId(projectId)) {
        return errorResponse("Invalid project ID format", 400);
      }
      query.projectId = projectId;
    } else if (clientId) {
      if (!isValidObjectId(clientId)) {
        return errorResponse("Invalid client ID format", 400);
      }
      const clientProjects = await Projects.find({ clientId }).select('_id');
      const projectIds = clientProjects.map(p => p._id);
      query.projectId = { $in: projectIds };
    } else {
      return errorResponse("Project ID or Client ID is required", 400);
    }

    if (staffId) {
      if (!isValidObjectId(staffId)) {
        return errorResponse("Invalid staff ID format", 400);
      }
      query.staffId = staffId;
    }

    // Import Contractor model dynamically
    const contractorModule = await import("@/lib/models/Xsite/Contractor");
    const ContractorModel = contractorModule.Contractor as Model<ContractorDocument>;

    // Find and populate staff details
    const contractors = await ContractorModel.find(query)
      .populate("staffId", "firstName lastName email phoneNumber")
      .sort({ createdAt: -1 });

    // Join live commitment status onto each contractor (not cached — this
    // route doesn't cache its response, so it's always fresh by construction).
    const commitmentsById = await findActiveCommitments(
      "contractor",
      contractors.map((c: any) => c._id)
    );
    // Step 4 (D4): a contractor sees only his own contracts; other staff
    // without access get names and work type, no amounts
    const viewOf = await contractViewer(session);
    const contractorsWithCommitment = (await Promise.all(contractors.map(async (c: any) => {
      const obj = c.toObject();
      // canManage and amountsHidden tell the new app which amounts and buttons to show
      const { view, canManage } = viewOf(obj);
      if (view === "hidden") return [];
      if (view === "names") return [{ ...namesOnly(obj), canManage: false, amountsHidden: true }];
      // Step 17: due now, paid and what is left to bill, for a contract that has works
      const full = (obj.workItems ?? []).length > 0 ? await contractSummary(c._id) : undefined;
      const summary = full && !canManage ? withoutMaterial(full) : full;
      return [{ ...obj, commitment: commitmentsById.get(String(c._id)) || null, canManage, amountsHidden: false, ...(summary ? { summary } : {}) }];
    }))).flat();

    if (staffId && contractorsWithCommitment.length > 0) {
      const allContracts = searchParams.get("all") === "true";
      if (allContracts) {
        return successResponse(contractorsWithCommitment, "All contractor details retrieved successfully");
      }
      // If requesting a specific staff member's contractor details, return the first matching contract
      return successResponse(contractorsWithCommitment[0], "Contractor details retrieved successfully");
    }

    return successResponse(contractorsWithCommitment, "Contractors list retrieved successfully");
  } catch (error: unknown) {
    console.error("GET /api/contractor error:", error);
    return errorResponse("Failed to fetch contractors", 500, error);
  }
};

// POST - Give a registered person a contract on a project. Someone who is not on the team yet joins it.
// `advance: { amount (paise), paymentDate?, notes? }` is saved with the contract, in the same write;
// `paidBy` says who paid it on a site with partners.
const createContractor = async (req: NextRequest) => {
  let session: Session;
  try {
    session = await checkValidClient(req, ["user", "superadmin"]);
  } catch (error) {
    return NextResponse.json(
      { success: false, message: error instanceof Error ? error.message : "Unauthorized" },
      { status: authStatus(error) }
    );
  }

  try {
    await connect();
    const data = await req.json();
    const { projectId, sectionId, staffId, contractType, totalAmount, paymentSchedule } = data;
    const sendsWorks = Array.isArray(data.workItems) && data.workItems.length > 0;
    const denied = await projectAccessError(session, projectId);
    if (denied) return denied;

    // Validate fields
    if (!projectId || !staffId || !contractType || (totalAmount === undefined && !sendsWorks)) {
      return errorResponse("Project ID, staff ID, contract type, and total amount are required", 400);
    }

    if (!isValidObjectId(projectId)) {
      return errorResponse("Invalid project ID format", 400);
    }

    if (!isValidObjectId(staffId)) {
      return errorResponse("Invalid staff ID format", 400);
    }

    // Verify project exists and fetch clientId
    const project = await Projects.findById(projectId).populate("clientId", "name");
    if (!project) {
      return errorResponse("Project not found", 404);
    }

    // Step 4 (D4): who may assign contracts; never your own
    const notAllowed = await contractChangeError(session, projectId, staffId);
    if (notAllowed) return notAllowed;

    // Import Staff model dynamically
    const staffModule = await import("@/lib/models/users/Staff");
    const StaffModel = staffModule.Staff as Model<StaffDocument>;

    // Verify staff member exists
    const staff = await StaffModel.findById(staffId);
    if (!staff) {
      return errorResponse("Staff member not found", 404);
    }

    const clientIdStr = project.clientId._id.toString();
    const clientName: string = project.clientId.name || "Client";

    // Everything is checked before anything is saved: a refused contract adds nobody to the team

    // Step 16: the works with their rates. The server works out every amount and the total.
    let planned: ReturnType<typeof worksForNewContract>;
    let retentionPercent = 0;
    let startDate: Date | undefined;
    let endDate: Date | undefined;
    try {
      planned = worksForNewContract(contractType, data);
      if (data.retentionPercent !== undefined) {
        retentionPercent = Number(data.retentionPercent);
        retentionOf(100, retentionPercent);
      }
      for (const [key, set] of [["startDate", (d: Date) => (startDate = d)], ["endDate", (d: Date) => (endDate = d)]] as const) {
        if (data[key]) {
          const d = new Date(data[key]);
          if (Number.isNaN(+d)) return errorResponse(`${key} must be a valid date`, 400);
          set(d);
        }
      }
    } catch (error) {
      if (error instanceof ContractRateError) return errorResponse(error.message, error.status);
      throw error;
    }
    const sectionIds: string[] = Array.isArray(data.sectionIds)
      ? data.sectionIds.filter((x: unknown): x is string => typeof x === "string" && x.trim() !== "")
      : sectionId ? [String(sectionId)] : [];
    const total = planned.legacy ? Number(totalAmount) : planned.works.reduce((sum, w) => sum + w.amount, 0) / 100;

    let advance: NewPayment | undefined;
    let attribution: PaymentAttribution | null = null;
    if (data.advance !== undefined && data.advance !== null) {
      const paise = data.advance.amount;
      if (typeof paise !== "number" || !Number.isInteger(paise) || paise <= 0) {
        return errorResponse("The advance must be a whole number of paise, above 0", 400);
      }
      if (paise > Math.round(total * 100)) return errorResponse("The advance can't be more than the contract amount.", 400);
      const details = paymentDetails(data.advance.paymentDate, data.advance.notes);
      if ("error" in details) return errorResponse(details.error, 400);
      const paidBy = await resolvePaymentAttribution(projectId, data.paidBy);
      if (!paidBy.ok) return errorResponse(paidBy.error, 400);
      attribution = paidBy.value;
      advance = { _id: new Types.ObjectId(), amount: paise / 100, paymentType: "advance", ...details };
    }

    const onTeam = staff.clients.some((c) => c.clientId.toString() === clientIdStr);
    if (!onTeam && !isOwnerOrAdmin(session)) {
      return errorResponse("This person is not on your team yet. Only the owner or an admin can add them.", 403);
    }

    // Import Contractor model dynamically
    const contractorModule = await import("@/lib/models/Xsite/Contractor");
    const ContractorModel = contractorModule.Contractor as Model<ContractorDocument>;

    // One contract for a person's work on a project: the same work again is opened, or edited by an old app
    let contractor = await ContractorModel.findOne({ projectId, staffId, contractType });
    if (contractor && advance) {
      return errorResponse("This person already has this work here. Open it and record the advance there.", 409);
    }

    // 1. Join the team, then the project
    if (!onTeam) await addContractorToTeam(String(staffId), clientIdStr, clientName);
    if (!staff.assignedProjects.some((p: any) => p.projectId.toString() === projectId)) {
      await assignStaffToProject(staffId, projectId, project.name, clientIdStr, clientName, { idempotent: true });
    }

    // 2. Mark them as a contractor here, and give the 'contractor' permission: the app shows the contractor
    // screens by that permission, not by the isContractor flag
    const member = (await StaffModel.findById(staffId)) ?? staff;
    member.clients.forEach((c) => {
      if (c.clientId.toString() === clientIdStr) c.isContractor = true;
    });
    member.permissions = [...new Set([...(member.permissions ?? []), "contractor"])];
    member.markModified("clients");
    member.markModified("permissions");
    await member.save();

    // 3. Create/Save Contractor document
    if (contractor) {
      // Problem 19: assigning the same person the same work again no longer overwrites the amount.
      if (!planned.legacy) {
        return successResponse({ ...contractor.toObject(), existing: true }, "This person already has this work here. Open it to add works or change a rate.", 200);
      }
      // An old app sends only a total: fine for a contract without rates, refused when it has rates
      if (hasRates(contractor.toObject() as unknown as ContractDoc)) return errorResponse(OLD_APP_MESSAGE, 409);
      const edited = await setContractTotal(ContractorModel, contractor._id, {
        totalAmount: Number(totalAmount),
        ...(sectionId ? { sectionId } : {}),
        ...(paymentSchedule ? { paymentSchedule } : {}),
      });
      if ("error" in edited) return edited.error;
      contractor = edited.contract;
      await syncLegacyWork(ContractorModel, contractor._id);
      contractor = (await ContractorModel.findById(contractor._id)) ?? contractor;
      console.log(`✅ Updated existing Contractor record ${contractor._id}`);
    } else {
      contractor = new ContractorModel({
        projectId,
        sectionId: sectionIds[0] ?? sectionId,
        sectionIds,
        staffId,
        contractType,
        totalAmount: total,
        workItems: planned.works.map((w) => ({ ...w, billedQty: 0, isActive: true })),
        retentionPercent,
        ...(startDate ? { startDate } : {}),
        ...(endDate ? { endDate } : {}),
        paymentSchedule: paymentSchedule || 'weekly',
        usedAmount: 0,
        ...(advance ? { payments: [advance], totalPaid: advance.amount } : {}),
      });
      await contractor.save();
      console.log(`✅ Created new Contractor record ${contractor._id}`);
      void notifyContractor({
        projectId, staffId, title: "New contract",
        body: `${clientName} gave you a contract on ${project.name}: ${contractType}.${onTeam ? "" : " You are now on their team."}`,
      });
    }
    const partnershipLedger = advance ? await afterPayment({ contractor, payment: advance, attribution, session, req, data }) : undefined;

    // 4. Invalidate Cache
    const keys = await safeRedisKeysCache("staff:*");
    if (keys.length > 0) {
      await safeRedisDelCache(...keys);
    }
    // Also invalidate project details cache to ensure new contractor updates are loaded
    await safeRedisDelCache(`project:${projectId}`);

    return successResponse(
      { ...contractor.toObject(), addedToTeam: !onTeam, ...(partnershipLedger ? { partnershipLedger } : {}) },
      "Contractor assigned successfully",
      201
    );
  } catch (error: unknown) {
    console.error("POST /api/contractor error:", error);
    return errorResponse("Failed to assign contractor", 500, error);
  }
};

// PATCH - Record payouts or update contractor status
const patchContractor = async (req: NextRequest) => {
  let session: Session;
  try {
    session = await checkValidClient(req, ["user", "superadmin"]);
  } catch (error) {
    return NextResponse.json(
      { success: false, message: error instanceof Error ? error.message : "Unauthorized" },
      { status: authStatus(error) }
    );
  }

  try {
    await connect();
    const data = await req.json();
    const { contractorId, action, amount, paymentType, notes, paymentDate, status, commitmentDate: rawCommitmentDate } = data;

    if (!contractorId) {
      return errorResponse("Contractor ID is required", 400);
    }
    const denied = await recordAccessError(session, Contractor, contractorId);
    if (denied) return denied;

    if (!isValidObjectId(contractorId)) {
      return errorResponse("Invalid contractor ID format", 400);
    }

    // Import Contractor model dynamically
    const contractorModule = await import("@/lib/models/Xsite/Contractor");
    const ContractorModel = contractorModule.Contractor as Model<ContractorDocument>;

    let contractor = await ContractorModel.findById(contractorId);
    if (!contractor) {
      return errorResponse("Contractor not found", 404);
    }

    // Step 4 (D4): who may change or pay this contract; never your own
    const notAllowed = await contractChangeError(session, contractor.projectId, contractor.staffId);
    if (notAllowed) return notAllowed;

    let partnershipLedger: LedgerResult = { status: "skipped", count: 0 };

    if (action === "add_payment") {
      if (amount === undefined || isNaN(Number(amount)) || Number(amount) <= 0) {
        return errorResponse("Valid payment amount is required", 400);
      }
      if (!paymentType) {
        return errorResponse("Payment type is required", 400);
      }
      // The payment is saved with one update that skips the schema's own
      // checks, so every value is checked here first
      if (!PAYMENT_TYPES.includes(paymentType)) {
        return errorResponse(`Payment type must be one of: ${PAYMENT_TYPES.join(", ")}`, 400);
      }
      const details = paymentDetails(paymentDate, notes);
      if ("error" in details) return errorResponse(details.error, 400);

      // Who paid, when the project has a partnership — checked before anything is written
      const attribution = await resolvePaymentAttribution(contractor.projectId, data.paidBy);
      if (!attribution.ok) {
        return errorResponse(attribution.error, 400);
      }

      // Optional — when supplied, when the still-outstanding balance will be
      // paid. Validated up front so a bad date never lands after the payment
      // itself has already been recorded below.
      let commitmentDate: Date | undefined;
      if (rawCommitmentDate) {
        const parsed = new Date(rawCommitmentDate);
        if (isNaN(parsed.getTime())) {
          return errorResponse("commitmentDate must be a valid date", 400);
        }
        commitmentDate = parsed;
      }

      // One write that adds the payment and works out totalPaid from all the
      // payments stored at that moment, so a payment saved at the same moment
      // is never lost (problem 5). A final payment completes the contract.
      const newPayment: NewPayment = { _id: new Types.ObjectId(), amount: Number(amount), paymentType, ...details };
      // Step 4 (problem 8, P6): never above the contract's balance unless it is
      // marked as an advance. Checked in the update itself, in paise, so two
      // payments at the same moment can't pass the balance together.
      const toPaise = (v: unknown) => ({ $round: [{ $multiply: [v, 100] }, 0] });
      const withinBalance =
        paymentType === "advance"
          ? {}
          : {
              $expr: {
                $lte: [
                  toPaise({ $add: [{ $sum: { $ifNull: ["$payments.amount", []] } }, newPayment.amount] }),
                  toPaise({ $ifNull: ["$totalAmount", 0] }),
                ],
              },
            };
      const saved = await ContractorModel.findOneAndUpdate(
        { _id: contractor._id, ...withinBalance },
        [
          { $set: { payments: { $concatArrays: [{ $ifNull: ["$payments", []] }, [{ $literal: newPayment }]] } } },
          {
            $set: {
              totalPaid: { $sum: "$payments.amount" },
              // A contract with rates is closed by the final settlement, not by a payment (Step 16)
              ...(paymentType === "final" && !hasRates(contractor.toObject() as unknown as ContractDoc) ? { status: "completed" } : {}),
              updatedAt: "$$NOW",
            },
          },
        ],
        { new: true }
      );
      if (!saved) {
        const now = (await ContractorModel.findById(contractor._id).select("totalAmount payments").lean()) as
          | { totalAmount?: number; payments?: { amount?: number }[] }
          | null;
        if (!now) return errorResponse("Contractor not found", 404);
        const paidSoFar = (now.payments ?? []).reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
        const balance = Math.max(0, Math.round(((Number(now.totalAmount) || 0) - paidSoFar) * 100) / 100);
        return errorResponse(
          `This is more than the balance of ₹${balance.toLocaleString("en-IN")}. Mark it as an advance to pay more.`,
          400
        );
      }
      contractor = saved;
      console.log(`✅ Recorded payment of ₹${amount} for contractor ${contractor._id}. Total Paid: ₹${contractor.totalPaid}`);

      partnershipLedger = await afterPayment({ contractor, payment: newPayment, attribution: attribution.value, session, req, data });

      // Track/clear the payment commitment against the freshly recorded
      // balance. Never let a commitment-tracking hiccup fail an otherwise-
      // successful payment.
      try {
        const remaining = contractor.totalAmount - contractor.totalPaid;
        if (remaining <= 0) {
          await autoResolveCommitment('contractor', contractor._id, 'paid_full');
        } else if (commitmentDate) {
          const projectModule = await import("@/lib/models/Project");
          const ProjectModel = projectModule.Projects;
          const project = await ProjectModel.findById(contractor.projectId).select("clientId name");

          const staffModule = await import("@/lib/models/users/Staff");
          const StaffModel = staffModule.Staff as Model<StaffDocument>;
          const staffDoc = await StaffModel.findById(contractor.staffId).select("firstName lastName");
          const staffName = staffDoc ? `${staffDoc.firstName} ${staffDoc.lastName}`.trim() : "Contractor";

          if (project) {
            await upsertCommitment({
              clientId: project.clientId,
              projectId: project._id,
              projectName: project.name,
              entityType: 'contractor',
              entityId: contractor._id,
              entityLabel: `${staffName} — ${contractor.contractType}`,
              amountDue: remaining,
              totalCost: contractor.totalAmount,
              commitmentDate,
            });
          }
        } else {
          // No new commitment date supplied — just refresh the amount on any
          // existing open commitment rather than creating one without a date.
          await refreshCommitmentAmountIfActive('contractor', contractor._id, remaining, contractor.totalAmount);
        }
      } catch (commitmentError) {
        console.error('⚠️ Payment commitment tracking failed for contractor (non-fatal):', commitmentError);
      }

    } else if (action === "update_status") {
      if (!status || !["active", "completed"].includes(status)) {
        return errorResponse("Valid status ('active' or 'completed') is required", 400);
      }

      if (status === "completed" && hasRates(contractor.toObject() as unknown as ContractDoc)) {
        return errorResponse("Close this contract with the final settlement: give back the security money, pay what is due, then complete it.", 409);
      }
      contractor.status = status;
      await contractor.save();
      console.log(`✅ Updated status of contractor ${contractor._id} to ${status}`);

    } else if (action === "edit_contractor") {
      const { totalAmount, contractType, paymentSchedule } = data;
      const changes: Record<string, unknown> = {};
      if (totalAmount !== undefined) {
        if (isNaN(Number(totalAmount)) || Number(totalAmount) < 0) {
          return errorResponse("Valid budget amount is required", 400);
        }
        if (hasRates(contractor.toObject() as unknown as ContractDoc)) return errorResponse(OLD_APP_MESSAGE, 409);
        changes.totalAmount = Number(totalAmount);
      }
      if (contractType) {
        changes.contractType = contractType;
      }
      if (paymentSchedule && ["daily", "weekly", "monthly"].includes(paymentSchedule)) {
        changes.paymentSchedule = paymentSchedule;
      }
      const edited = await setContractTotal(ContractorModel, contractor._id, changes);
      if ("error" in edited) return edited.error;
      contractor = edited.contract;
      if (changes.totalAmount !== undefined) {
        await syncLegacyWork(ContractorModel, contractor._id);
        contractor = (await ContractorModel.findById(contractor._id)) ?? contractor;
      }
      console.log(`✅ Edited contractor ${contractor._id} budget to ₹${totalAmount}`);

    } else {
      return errorResponse("Valid action ('add_payment', 'update_status', or 'edit_contractor') is required", 400);
    }

    // Invalidate Cache
    const keys = await safeRedisKeysCache("staff:*");
    if (keys.length > 0) {
      await safeRedisDelCache(...keys);
    }
    await safeRedisDelCache(`project:${contractor.projectId.toString()}`);

    return successResponse(
      action === "add_payment" ? { ...contractor.toObject(), partnershipLedger } : contractor,
      action === "add_payment" ? "Payment recorded successfully" : "Contractor updated successfully"
    );
  } catch (error: unknown) {
    console.error("PATCH /api/contractor error:", error);
    return errorResponse("Failed to update contractor", 500, error);
  }
};

// DELETE - Remove contractor budget allocation and reset staff flag if necessary
export const DELETE = async (req: NextRequest) => {
  let session: Session;
  try {
    session = await checkValidClient(req, ["user", "superadmin"]);
  } catch (error) {
    return NextResponse.json(
      { success: false, message: error instanceof Error ? error.message : "Unauthorized" },
      { status: authStatus(error) }
    );
  }

  try {
    await connect();
    const { searchParams } = new URL(req.url);
    const contractorId = searchParams.get("contractorId");

    if (!contractorId || !isValidObjectId(contractorId)) {
      return errorResponse("Valid contractor ID is required", 400);
    }
    const denied = await recordAccessError(session, Contractor, contractorId);
    if (denied) return denied;

    // Import Contractor model dynamically
    const contractorModule = await import("@/lib/models/Xsite/Contractor");
    const ContractorModel = contractorModule.Contractor as Model<ContractorDocument>;

    const contractor = await ContractorModel.findById(contractorId);
    if (!contractor) {
      return errorResponse("Contractor not found", 404);
    }

    // Step 4 (D4): who may delete this contract; never your own
    const notAllowed = await contractChangeError(session, contractor.projectId, contractor.staffId);
    if (notAllowed) return notAllowed;

    // Step 16: a contract with bills or payments is closed, not deleted
    const hasBills = await Bill.exists({ contractId: contractor._id, status: { $ne: "void" } });
    if (hasBills || (contractor.payments ?? []).length > 0) {
      return errorResponse("This contract has bills or payments, so it can't be deleted. Close it with the final settlement instead.", 409);
    }

    const projectId = contractor.projectId.toString();
    const staffId = contractor.staffId.toString();

    // Delete contractor
    await ContractorModel.findByIdAndDelete(contractorId);
    console.log(`❌ Deleted Contractor record ${contractorId}`);

    // Payments made on this contract stop counting toward the project's partnership
    await voidLedgerForSource("contractor", [contractorId], "Contract deleted");

    // Its payments are reversed in the new money records (plan step 10)
    await mirrorContractDeleted(projectId, contractorId, (session as { loginUserId?: string }).loginUserId);

    // Its promise closes with it, so no reminder goes out for a deleted contract (Step 5)
    try {
      await resolveCommitments("contractor", [contractorId], "deleted");
    } catch (promiseError) {
      console.error("Closing the promise of a deleted contract failed (non-fatal):", promiseError);
    }

    // Automatically remove staff from project assignment when contractor record is deleted
    try {
      await removeStaffFromProject(staffId, projectId);
      console.log(`✅ Unassigned staff ${staffId} from project ${projectId} upon contractor deletion.`);
    } catch (unassignError) {
      console.error(`⚠️ Failed to unassign staff ${staffId} from project ${projectId}:`, unassignError);
    }

    // Check if this staff member has any remaining contracts for this client/project
    const projectModule = await import("@/lib/models/Project");
    const ProjectModel = projectModule.Projects;
    const project = await ProjectModel.findById(projectId);
    
    if (project) {
      const clientIdStr = project.clientId.toString();
      
      // Get all projects for this client
      const clientProjects = await ProjectModel.find({ clientId: clientIdStr }).select("_id");
      const clientProjectIds = clientProjects.map((p: any) => p._id);

      const remainingContractsCount = await ContractorModel.countDocuments({
        projectId: { $in: clientProjectIds },
        staffId
      });

      if (remainingContractsCount === 0) {
        const staffModule = await import("@/lib/models/users/Staff");
        const StaffModel = staffModule.Staff as Model<StaffDocument>;
        const staff = await StaffModel.findById(staffId);
        if (staff) {
          let staffChanged = false;

          const clientIndex = staff.clients.findIndex(
            (c: any) => c.clientId.toString() === clientIdStr
          );
          if (clientIndex !== -1) {
            staff.clients[clientIndex].isContractor = false;
            staff.markModified("clients");
            staffChanged = true;
            console.log(`✅ Set isContractor: false for staff ${staffId} under client ${clientIdStr}`);
          }

          // Revoke the global 'contractor' permission only when the staff has no
          // remaining contracts across ANY client/project (permissions are global,
          // not per-client, so a contract under another client must keep it).
          // Active partners keep it too: partners are given every permission.
          if (Array.isArray(staff.permissions) && staff.permissions.includes("contractor")) {
            const totalRemaining = await ContractorModel.countDocuments({ staffId });
            const isPartner = await Partnership.exists({
              status: "active",
              partners: { $elemMatch: { partnerId: staffId, status: "active" } },
            });
            if (totalRemaining === 0 && !isPartner) {
              staff.permissions = staff.permissions.filter((p) => p !== "contractor");
              staff.markModified("permissions");
              staffChanged = true;
              console.log(`✅ Revoked 'contractor' permission from staff ${staffId}`);
            }
          }

          if (staffChanged) {
            await staff.save();
          }
        }
      }
    }

    // Invalidate Cache
    const keys = await safeRedisKeysCache("staff:*");
    if (keys.length > 0) {
      await safeRedisDelCache(...keys);
    }
    await safeRedisDelCache(`project:${projectId}`);

    return successResponse(null, "Contractor deleted successfully");
  } catch (error: unknown) {
    console.error("DELETE /api/contractor error:", error);
    return errorResponse("Failed to delete contractor", 500, error);
  }
};



// A request sent twice (same requestId) is done once; the second answer repeats the first (plan step 9)
export const PATCH = withRequestId("contractor", patchContractor);
export const POST = withRequestId("POST /api/contractor", createContractor);
