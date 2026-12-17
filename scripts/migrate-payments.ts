/**
 * Step 11 of the payments plan: moves old data into bills and payments.
 *
 *   npx ts-node -r tsconfig-paths/register scripts/migrate-payments.ts                      dry run: writes nothing
 *   npx ts-node -r tsconfig-paths/register scripts/migrate-payments.ts --client <id>        one company only
 *   npx ts-node -r tsconfig-paths/register scripts/migrate-payments.ts --apply --confirm-backup
 *
 * Needs `npm i -D ts-node tsconfig-paths` first (not installed in this project yet).
 *
 * Do it in this order, never skip a step:
 *   1. Take a backup of the database, and test that it restores (plan/later.md).
 *   2. Run `node scripts/mark-order-batches.js` (dry run, then --apply).
 *   3. Run this script as a dry run on a COPY of the live data, read the report, and
 *      check that "unexplained" is 0 for every project.
 *   4. Only then run it with --apply on the live database. Running it again is safe.
 * The report is also saved to the file given with --out <file>.
 *
 * What it never does: merge vendors, close promises, or make a bill for stock that has no
 * payment details. Those are listed in the report for the owner.
 */
import fs from "fs";
import mongoose from "mongoose";
import { migratePayments } from "../lib/services/money/migrate";

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

async function main() {
  const apply = process.argv.includes("--apply");
  if (apply && !process.argv.includes("--confirm-backup")) {
    console.error("Refusing to write: add --confirm-backup once the database is backed up and the backup restores.");
    process.exit(1);
  }
  const uri = process.env.MONGODB_URI || process.env.DB_URL;
  if (!uri) {
    console.error("MONGODB_URI / DB_URL not found in the environment");
    process.exit(1);
  }
  await mongoose.connect(uri);
  console.log(apply ? "APPLYING: bills and payments will be written" : "Dry run: nothing will be written (add --apply --confirm-backup to write)");
  const report = await migratePayments({ apply, clientId: arg("--client"), projectId: arg("--project"), log: (m) => console.log(m) });

  const rupees = (paise: number) => `₹${(paise / 100).toLocaleString("en-IN")}`;
  console.log(`\n${apply ? "Made" : "Would make"}: ${report.created.payees} vendors/contractors, ${report.created.bills} bills, ${report.created.payments} payments`);
  console.log("\nProject totals (bought / paid), old stock against new bills:");
  for (const p of report.projects) {
    console.log(`  ${p.projectName}: old ${rupees(p.old.billed)} / ${rupees(p.old.paid)}, new ${rupees(p.new.billed)} / ${rupees(p.new.paid)}`);
    for (const d of p.differences) console.log(`      explained: ${d.kind}: ${rupees(d.billed)} / ${rupees(d.paid)}. ${d.note}`);
    if (p.unexplained.billed || p.unexplained.paid) {
      console.log(`      ⚠ NOT EXPLAINED: ${rupees(p.unexplained.billed)} / ${rupees(p.unexplained.paid)}. Look at this project before going on.`);
    }
  }
  const c = report.check;
  const list = (title: string, rows: unknown[], line: (r: never) => string) => {
    if (!rows.length) return;
    console.log(`\n${title} (${rows.length}):`);
    rows.forEach((r) => console.log(`  ${line(r as never)}`));
  };
  list("Stock with no payment details: NOT moved, owner to decide", c.batchesWithoutPaymentInfo, (r: { projectName: string; name: string; vendor?: string; amount: number }) => `${r.projectName}: ${r.name}${r.vendor ? ` (${r.vendor})` : ""} ${rupees(r.amount)}`);
  list("Paid more than the bill", c.paidMoreThanBilled, (r: { source: string; amount: number }) => `${r.source}: ${rupees(r.amount)}`);
  list("Open promises whose batch or contract is gone: owner to confirm each", c.orphanPromises, (r: { label: string; vendor?: string; projectName?: string; amountDue: number }) => `${r.projectName ?? ""}: ${r.label}${r.vendor ? ` (${r.vendor})` : ""} ${rupees(r.amountDue)}`);
  list("Imported dues with no promise date", c.importDuesWithoutPromise, (r: { projectName: string; name: string; due: number }) => `${r.projectName}: ${r.name} ${rupees(r.due)}`);
  list("Orders that no longer match their site", c.ordersNoLongerMatching, (r: { orderNo: string; reason?: string }) => `${r.orderNo}: ${r.reason ?? ""}`);
  list("Vendor names that may be one vendor: owner to merge", c.similarVendorNames, (r: { names: string[] }) => r.names.join("  |  "));
  list("Contracts: an 'Opening work' bill waits for the owner to confirm", c.contractsToConfirm, (r: { projectName: string; contractor: string; opening: number; paid: number }) => `${r.projectName}: ${r.contractor}, opening work ${rupees(r.opening)}, paid ${rupees(r.paid)}`);

  const out = arg("--out");
  if (out) {
    fs.writeFileSync(out, JSON.stringify(report, null, 2));
    console.log(`\nReport saved to ${out}`);
  }
}

main()
  .catch((error) => {
    console.error("Failed:", error);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
