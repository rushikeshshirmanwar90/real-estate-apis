// GET /api/contractor/costs?projectId=   approved work bills as cost lines, for Insights and the reports.
// A contractor with works logs labor as counts only, so this is where that money shows. Amounts are in
// rupees, less discounts. Only the contracts whose amounts the caller may see; opening bills of migrated
// contracts are left out, because their labor entries already carry that money.
import { NextRequest, NextResponse } from "next/server";
import { Types, type Model } from "mongoose";
import { authErrorResponse, projectAccessError } from "@/lib/auth/session";
import { checkValidClient, type Session } from "@/lib/auth";
import { contractViewer } from "@/lib/auth/contractorAccess";
import connect from "@/lib/db";
import { Bill } from "@/lib/models/Xsite/Bill";
import * as contractorModels from "@/lib/models/Xsite/Contractor";
import * as staffModels from "@/lib/models/users/Staff";
import { errorResponse, successResponse } from "@/lib/utils/api-response";

const { Contractor } = contractorModels as unknown as { Contractor: Model<Record<string, unknown>> };
const { Staff } = staffModels as unknown as { Staff: Model<Record<string, unknown>> };

interface ContractRow {
  _id: Types.ObjectId;
  projectId: Types.ObjectId;
  staffId: Types.ObjectId;
  contractType?: string;
  sectionId?: string;
  sectionIds?: string[];
}

export const GET = async (req: NextRequest) => {
  let session: Session;
  try {
    session = await checkValidClient(req, ["user", "superadmin"]);
  } catch (error) {
    return authErrorResponse(error);
  }
  const projectId = new URL(req.url).searchParams.get("projectId") ?? "";
  if (!Types.ObjectId.isValid(projectId)) return errorResponse("projectId is required", 400);
  const denied = await projectAccessError(session, projectId);
  if (denied) return denied;
  await connect();

  const bills = await Bill.find({
    projectId: new Types.ObjectId(projectId),
    kind: "work",
    status: { $in: ["open", "paid"] },
    sourceKey: { $not: /^migrate:/ },
  })
    .select("contractId billDate total discount items")
    .sort({ billDate: -1 })
    .lean();

  const contracts = (await Contractor.find({ _id: { $in: bills.map((b) => b.contractId) } })
    .select("projectId staffId contractType sectionId sectionIds")
    .lean()) as unknown as ContractRow[];
  const viewer = await contractViewer(session);
  const visible = new Map(contracts.filter((c) => viewer(c).view === "full").map((c) => [String(c._id), c]));
  const staff = (await Staff.find({ _id: { $in: [...visible.values()].map((c) => c.staffId) } })
    .select("firstName lastName")
    .lean()) as Array<Record<string, unknown>>;
  const names = new Map(staff.map((s) => [String(s._id), [s.firstName, s.lastName].filter(Boolean).join(" ")]));

  const costs = bills.flatMap((b) => {
    const c = visible.get(String(b.contractId));
    if (!c) return [];
    const sections = (c.sectionIds?.length ? c.sectionIds : c.sectionId ? [c.sectionId] : []).map(String);
    return [{
      _id: String(b._id),
      kind: "work_bill",
      contractId: String(b.contractId),
      type: names.get(String(c.staffId)) || "Contractor",
      category: c.contractType || "Contract",
      works: b.items.map((i) => i.name).join(", "),
      totalCost: (b.total - b.discount) / 100,
      // A bill for several sections, or none, belongs to the whole project
      sectionId: sections.length === 1 ? sections[0] : null,
      date: b.billDate,
    }];
  });

  return successResponse({ costs, amountsHidden: bills.length > 0 && costs.length < bills.length }, "Work bill costs") as NextResponse;
};
