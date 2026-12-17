/* eslint-disable @typescript-eslint/no-require-imports -- a plain Node script, run with node */
/**
 * Lists open payment promises whose material batch or contract no longer
 * exists (payments plan, Step 5). Read only: it never closes anything. Some of
 * these are real dues lost through problem 1; the owner decides in Step 11.
 *
 *   node scripts/list-orphan-promises.js
 */

async function listOrphanPromises(db) {
  const open = await db
    .collection('paymentcommitments')
    .find(
      { status: { $ne: 'resolved' } },
      { projection: { entityType: 1, entityId: 1, entityLabel: 1, vendorName: 1, projectName: 1, amountDue: 1, commitmentDate: 1, status: 1 } }
    )
    .toArray();
  const idsOf = (type) => open.filter((c) => c.entityType === type).map((c) => c.entityId);

  const materialIds = idsOf('material');
  const projects = materialIds.length
    ? await db
        .collection('projects')
        .find({ 'MaterialAvailable._id': { $in: materialIds } }, { projection: { 'MaterialAvailable._id': 1 } })
        .toArray()
    : [];
  const contractIds = idsOf('contractor');
  const contracts = contractIds.length
    ? await db.collection('contractors').find({ _id: { $in: contractIds } }, { projection: { _id: 1 } }).toArray()
    : [];

  const found = new Set([
    ...projects.flatMap((p) => (p.MaterialAvailable || []).map((m) => String(m._id))),
    ...contracts.map((c) => String(c._id)),
  ]);
  return open.filter((c) => !found.has(String(c.entityId)));
}

module.exports = { listOrphanPromises };

if (require.main === module) {
  require('dotenv').config({ path: '.env.local' });
  require('dotenv').config({ path: '.env' });
  const { MongoClient } = require('mongodb');
  const MONGODB_URI = process.env.MONGODB_URI || process.env.DB_URL;
  if (!MONGODB_URI) {
    console.error('MONGODB_URI / DB_URL not found in environment');
    process.exit(1);
  }

  (async () => {
    const client = new MongoClient(MONGODB_URI);
    try {
      await client.connect();
      console.log('Read only: nothing is closed or changed');
      const rows = await listOrphanPromises(client.db());
      console.log(`\nOpen promises whose batch or contract is gone (for Step 11): ${rows.length}`);
      for (const r of rows) {
        const date = r.commitmentDate ? new Date(r.commitmentDate).toISOString().slice(0, 10) : '-';
        const who = r.vendorName ? `${r.entityLabel} (${r.vendorName})` : r.entityLabel;
        console.log(`  ${r._id}  ${r.entityType} ${r.entityId}  ${r.projectName || ''}: ${who}, ₹${r.amountDue} due ${date} [${r.status}]`);
      }
    } catch (error) {
      console.error('Failed:', error);
      process.exitCode = 1;
    } finally {
      await client.close();
    }
  })();
}
