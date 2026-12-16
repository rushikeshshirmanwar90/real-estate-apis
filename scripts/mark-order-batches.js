/* eslint-disable @typescript-eslint/no-require-imports -- a plain Node script, run with node */
/**
 * Marks the site batches of shop orders received before the orderId marker
 * existed (payments-plane.md, Step 3A R3 point 2).
 *
 * For every order with materialBatchIds, each of those batches still on the
 * order's site gets orderId = the order's _id, only where it has no marker.
 * It never changes a marker that is already there, so it is safe to run twice.
 * The app does not need it to be correct (it also looks batches up through the
 * order); it makes those lookups cheaper and keeps the data plain.
 *
 * It also lists, for Step 11:
 *   missing   — order batches no longer on the site (deleted before Step 3A)
 *   untracked — order batches with no payment status (received without payment info)
 *   conflicts — batches already marked with another order (not changed)
 *
 * Take a backup first.
 * Dry run (default, writes nothing):
 *   node scripts/mark-order-batches.js
 * Apply:
 *   node scripts/mark-order-batches.js --apply
 */

async function markOrderBatches(db, { apply = false, log = () => {} } = {}) {
  const report = { orders: 0, toMark: 0, marked: 0, missing: [], untracked: [], conflicts: [] };
  const orders = db
    .collection('materialorders')
    .find({ 'materialBatchIds.0': { $exists: true } }, { projection: { orderNo: 1, projectId: 1, materialBatchIds: 1 } });

  for await (const order of orders) {
    report.orders += 1;
    const project = await db
      .collection('projects')
      .findOne(
        { _id: order.projectId },
        { projection: { 'MaterialAvailable._id': 1, 'MaterialAvailable.orderId': 1, 'MaterialAvailable.paymentStatus': 1 } }
      );
    const onSite = new Map((project?.MaterialAvailable || []).map((m) => [String(m._id), m]));

    const missing = [];
    const untracked = [];
    const conflicts = [];
    const toMark = [];
    for (const raw of order.materialBatchIds) {
      const id = String(raw);
      const batch = onSite.get(id);
      if (!batch) {
        missing.push(id);
        continue;
      }
      if (batch.paymentStatus == null) untracked.push(id);
      // The stored id itself, so it is the same BSON type as the batch's _id
      if (batch.orderId == null) toMark.push(raw);
      else if (String(batch.orderId) !== String(order._id)) conflicts.push(id);
    }
    if (missing.length) report.missing.push({ orderNo: order.orderNo, batchIds: missing });
    if (untracked.length) report.untracked.push({ orderNo: order.orderNo, batchIds: untracked });
    if (conflicts.length) report.conflicts.push({ orderNo: order.orderNo, batchIds: conflicts });
    report.toMark += toMark.length;

    if (apply && toMark.length) {
      // Only batches still without a marker, so a second run (or the app marking
      // meanwhile) is never overwritten
      const result = await db.collection('projects').updateOne(
        { _id: order.projectId },
        { $set: { 'MaterialAvailable.$[b].orderId': order._id } },
        { arrayFilters: [{ 'b._id': { $in: toMark }, 'b.orderId': { $exists: false } }] }
      );
      if (result.modifiedCount) report.marked += toMark.length;
      log(`${order.orderNo}: marked ${toMark.length} batch(es)`);
    } else if (toMark.length) {
      log(`${order.orderNo}: would mark ${toMark.length} batch(es)`);
    }
  }
  return report;
}

module.exports = { markOrderBatches };

if (require.main === module) {
  require('dotenv').config({ path: '.env.local' });
  require('dotenv').config({ path: '.env' });
  const { MongoClient } = require('mongodb');
  const APPLY = process.argv.includes('--apply');
  const MONGODB_URI = process.env.MONGODB_URI || process.env.DB_URL;
  if (!MONGODB_URI) {
    console.error('MONGODB_URI / DB_URL not found in environment');
    process.exit(1);
  }

  (async () => {
    const client = new MongoClient(MONGODB_URI);
    try {
      await client.connect();
      console.log(APPLY ? 'Applying: marking order batches' : 'Dry run: nothing will be written (add --apply to write)');
      const report = await markOrderBatches(client.db(), { apply: APPLY, log: (m) => console.log(m) });
      console.log(`\nOrders with batches: ${report.orders}`);
      console.log(`Batches ${APPLY ? 'marked' : 'to mark'}: ${APPLY ? report.marked : report.toMark}`);
      const list = (title, rows) => {
        if (!rows.length) return;
        console.log(`\n${title} (for Step 11):`);
        for (const r of rows) console.log(`  ${r.orderNo}: ${r.batchIds.join(', ')}`);
      };
      list('Order batches no longer on the site', report.missing);
      list('Order batches without a payment status', report.untracked);
      list('Batches already marked with another order (not changed)', report.conflicts);
    } catch (error) {
      console.error('Failed:', error);
      process.exitCode = 1;
    } finally {
      await client.close();
    }
  })();
}
