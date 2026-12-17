// Shared by the contract work routes (payments plan, Step 16): sign the caller in, find the
// contract, and decide how the caller may act on it.
import { NextRequest, NextResponse } from "next/server";
import { Types, type Model } from "mongoose";
import { authStatus, checkValidClient, type Session } from "@/lib/auth";
import { contractChangeError, contractViewer } from "@/lib/auth/contractorAccess";
import { canAccessClient } from "@/lib/auth/session";
import connect from "@/lib/db";
import * as contractorModels from "@/lib/models/Xsite/Contractor";
import { contractClientId, type ContractDoc } from "@/lib/services/contractWork";
import { errorResponse } from "@/lib/utils/api-response";
import { moneyAccess } from "./access";
import { MoneyError, type MoneyActor } from "./index";
import { ContractRateError } from "@/lib/services/contractRates";

const { Contractor } = contractorModels as unknown as { Contractor: Model<Record<string, unknown>> };

export type ContractCaller =
  | {
      denied?: undefined;
      session: Session;
      contract: ContractDoc;
      clientId: Types.ObjectId;
      actor: MoneyActor;
      /** manager: owner, admin, partner (or manageContractors staff) on this contract; own: the contractor himself */
      mode: "manager" | "own";
      canView: boolean;
    }
  | { denied: NextResponse };

const deny = (message: string, status: number): { denied: NextResponse } => ({ denied: errorResponse(message, status) });

/** `mode: "manager"` is checked with the same rule as changing a contract; `"own"` is the contractor on his own contract */
export async function callerOf(req: NextRequest, contractId: string, { allow }: { allow: Array<"manager" | "own"> }): Promise<ContractCaller> {
  let session: Session;
  try {
    session = await checkValidClient(req, ["user", "superadmin"]);
  } catch (error) {
    return { denied: NextResponse.json({ success: false, message: error instanceof Error ? error.message : "Unauthorized" }, { status: authStatus(error) }) };
  }
  if (!Types.ObjectId.isValid(contractId)) return deny("A valid contract id is required", 400);
  await connect();
  const contract = (await Contractor.findById(contractId).lean()) as unknown as ContractDoc | null;
  if (!contract) return deny("Contractor not found", 404);
  const clientId = await contractClientId(contract.projectId).catch(() => null);
  if (!clientId || !canAccessClient(session, clientId)) return deny("Contractor not found", 404);

  const own = session.kind === "user" && String(contract.staffId) === session.userId;
  let mode: "manager" | "own";
  if (own) {
    if (!allow.includes("own")) return deny("You can't do this on your own contract.", 403);
    mode = "own";
  } else {
    if (!allow.includes("manager")) return deny("You can't do this.", 403);
    const notAllowed = await contractChangeError(session, contract.projectId, contract.staffId);
    if (notAllowed) return { denied: notAllowed };
    mode = "manager";
  }
  const found = await moneyAccess(session, clientId);
  if (found.denied) return { denied: found.denied };
  const canView = (await contractViewer(session))(contract).view === "full";
  return { session, contract, clientId, actor: found.access.actor, mode, canView };
}

/** MoneyError or ContractRateError → its status; anything else → 500 */
export function answerFor(error: unknown, what: string): NextResponse {
  if (error instanceof MoneyError || error instanceof ContractRateError) return errorResponse(error.message, error.status);
  if ((error as { name?: string } | null)?.name === "TransactionsUnavailableError") {
    return errorResponse("Payments need the database to be set up for transactions. Try again later.", 503);
  }
  console.error(`${what} error:`, error);
  return errorResponse(`Failed to ${what}`, 500, error);
}
