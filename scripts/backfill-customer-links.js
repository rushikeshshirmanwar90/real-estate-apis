/**
 * Link buyers already saved on booked flats to the xsite customer app (customerlogin.md §3.3, step 8).
 *
 * Before the "Link customer" button existed, builders typed the buyer's name/phone/email straight
 * onto the flat (Building.floors[].units[].customerInfo) with no customerId, so those buyers can't
 * sign in. For every BOOKED flat that has a customerInfo.email but no customerId, this does what
 * POST /api/customer/assign does:
 *   - finds the buyer's Customer by email (same builder only) or creates one (verified: false),
 *   - creates a password-less LoginUser(userType "customer") if missing, so they sign in by OTP,
 *   - sets unit.customerInfo.customerId and pushes the flat onto Customer.myFlats.
 *
 * It skips (and lists why) anything it can't link safely:
 *   flat not Booked · invalid email · email used by another builder's customer · email used by a
 *   staff/admin login · missing/invalid 10-digit phone for a new customer · phone already used by
 *   another customer · building with no builder (clientId).
 * Row-house houses have no contact fields to backfill from, so they're not touched.
 *
 * Dry run (default, writes nothing):
 *   node scripts/backfill-customer-links.js
 * Apply:
 *   node scripts/backfill-customer-links.js --apply
 * Only one builder:
 *   node scripts/backfill-customer-links.js --client=<clientId> [--apply]
 */

const mongoose = require('mongoose');
require('dotenv').config({ path: '.env.local' });
require('dotenv').config({ path: '.env' });

const APPLY = process.argv.includes('--apply');
const CLIENT_ARG = (process.argv.find((a) => a.startsWith('--client=')) || '').split('=')[1] || null;
const MONGODB_URI = process.env.MONGODB_URI || process.env.DB_URL;

if (!MONGODB_URI) {
  console.error('❌ MONGODB_URI / DB_URL not found in environment');
  process.exit(1);
}
if (CLIENT_ARG && !mongoose.Types.ObjectId.isValid(CLIENT_ARG)) {
  console.error('❌ --client must be a valid ObjectId');
  process.exit(1);
}

const { ObjectId } = mongoose.Types;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const escapeRegex = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Same rules as lib/services/customerLinks.ts normalizePhone
const normalizePhone = (raw) => {
  let digits = raw == null ? '' : String(raw).replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  return digits;
};

// "Rahul Patil" → Rahul / Patil; one word → Rahul / Rahul's last name left as "-" (schema requires it)
const splitName = (name, email) => {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { firstName: email.split('@')[0], lastName: '-' };
  if (parts.length === 1) return { firstName: parts[0], lastName: '-' };
  return { firstName: parts[0], lastName: parts.slice(1).join(' ') };
};

// Clears the same keys as invalidateBuildingCache so the apps show the links at once
const clearBuildingCaches = async (buildings) => {
  if (process.env.REDIS_ENABLED !== 'true' || buildings.length === 0) return;
  let Redis;
  try {
    Redis = require('ioredis');
  } catch {
    return;
  }
  const client = new Redis({
    host: process.env.REDIS_HOST || 'localhost',
    port: parseInt(process.env.REDIS_PORT || '6379', 10),
    password: process.env.REDIS_PASSWORD,
    lazyConnect: true,
    maxRetriesPerRequest: 1,
  });
  try {
    await client.connect();
    const keys = new Set(['buildings:all']);
    for (const b of buildings) {
      keys.add(`building:${b._id}`);
      if (b.projectId) keys.add(`buildings:project:${b.projectId}`);
    }
    await client.del(...keys);
    console.log(`🧹 Cleared ${keys.size} building cache key(s)`);
  } catch (e) {
    console.warn(`⚠️  Couldn't clear Redis caches (${e.message}). They expire within a day.`);
  } finally {
    client.disconnect();
  }
};

const run = async () => {
  await mongoose.connect(MONGODB_URI);
  console.log(`✅ Connected${APPLY ? '' : '  (DRY RUN — pass --apply to write)'}\n`);
  const db = mongoose.connection.db;
  const buildingsCol = db.collection('buildings');
  const projectsCol = db.collection('projects');
  const customersCol = db.collection('customers');
  const loginUsersCol = db.collection('loginusers');

  // Flats with an email on them and no linked login yet
  const buildings = await buildingsCol
    .find(
      { 'floors.units.customerInfo.email': { $exists: true, $nin: [null, ''] } },
      { projection: { name: 1, projectId: 1, clientId: 1, floors: 1 } }
    )
    .toArray();

  const projectIds = [...new Set(buildings.map((b) => String(b.projectId || '')).filter((id) => ObjectId.isValid(id)))];
  const projects = await projectsCol
    .find({ _id: { $in: projectIds.map((id) => new ObjectId(id)) } }, { projection: { name: 1, clientId: 1 } })
    .toArray();
  const projectById = new Map(projects.map((p) => [String(p._id), p]));

  const stats = { linked: 0, newCustomers: 0, newLogins: 0, skipped: 0 };
  const skipped = [];
  const touched = new Map();
  // New customers created in this run, by email (a buyer with two flats is created once)
  const createdByEmail = new Map();

  for (const b of buildings) {
    const project = projectById.get(String(b.projectId));
    const clientId = String(b.clientId || project?.clientId || '');
    const where = `${project?.name || 'No project'} › ${b.name}`;
    if (CLIENT_ARG && clientId !== CLIENT_ARG) continue;

    for (const f of b.floors || []) {
      for (const u of f.units || []) {
        const info = u.customerInfo;
        if (!info || !info.email || info.customerId) continue;

        const label = `${where} › Flat ${u.unitNumber}`;
        const skip = (reason) => {
          stats.skipped += 1;
          skipped.push({ flat: label, email: info.email, reason });
        };

        if (u.status !== 'Booked') { skip(`flat is "${u.status || 'no status'}", not Booked`); continue; }
        if (!ObjectId.isValid(clientId)) { skip('building has no builder (clientId)'); continue; }

        const email = String(info.email).trim().toLowerCase();
        if (!EMAIL_RE.test(email)) { skip('invalid email'); continue; }

        let customer =
          createdByEmail.get(email) ||
          (await customersCol.findOne({ email: new RegExp(`^${escapeRegex(email)}$`, 'i') }));
        if (customer && String(customer.clientId) !== clientId) { skip("email belongs to another builder's customer"); continue; }

        const login = await loginUsersCol.findOne({ email: new RegExp(`^${escapeRegex(email)}$`, 'i') });
        if (login && login.userType !== 'customer') { skip(`email is a ${login.userType} login`); continue; }

        let isNew = false;
        if (!customer) {
          const phone = normalizePhone(info.phone);
          if (!/^\d{10}$/.test(phone)) { skip('no valid 10-digit phone to create the customer with'); continue; }
          const phoneOwner = await customersCol.findOne({ phoneNumber: phone }, { projection: { email: 1 } });
          if (phoneOwner) { skip(`phone already used by customer ${phoneOwner.email}`); continue; }

          const { firstName, lastName } = splitName(info.name, email);
          customer = {
            _id: new ObjectId(),
            firstName,
            lastName,
            email,
            phoneNumber: phone,
            clientId: new ObjectId(clientId),
            verified: false,
            myFlats: [],
            myHouses: [],
            createdAt: new Date(),
            updatedAt: new Date(),
          };
          isNew = true;
        }

        console.log(`${APPLY ? '🔗' : '•'} ${label}  →  ${email}${isNew ? '  (new customer)' : ''}${login ? '' : '  (+ login)'}`);

        if (APPLY) {
          if (isNew) await customersCol.insertOne(customer);
          if (!login) {
            await loginUsersCol.insertOne({ email, userType: 'customer', tokenVersion: 0, createdAt: new Date(), updatedAt: new Date() });
          }
          await buildingsCol.updateOne(
            { _id: b._id },
            {
              $set: {
                'floors.$[f].units.$[u].customerInfo.customerId': String(customer._id),
                'floors.$[f].units.$[u].customerInfo.email': email,
                'floors.$[f].units.$[u].customerInfo.assignedBy': 'backfill-customer-links',
              },
            },
            { arrayFilters: [{ 'f._id': f._id }, { 'u._id': u._id }] }
          );
          await customersCol.updateOne(
            { _id: customer._id, 'myFlats.unitId': { $ne: u._id } },
            {
              $push: {
                myFlats: { buildingId: b._id, floorId: f._id, unitId: u._id, unitNumber: u.unitNumber, assignedAt: new Date() },
              },
            }
          );
        }

        if (isNew) {
          stats.newCustomers += 1;
          createdByEmail.set(email, customer);
        }
        if (!login) stats.newLogins += 1;
        stats.linked += 1;
        touched.set(String(b._id), b);
      }
    }
  }

  if (skipped.length) {
    console.log(`\n⏭️  Skipped ${skipped.length} flat(s):`);
    for (const s of skipped) console.log(`   - ${s.flat}  <${s.email}>  ${s.reason}`);
  }

  console.log(
    `\n${APPLY ? '✅ Done' : '📝 Dry run'}: ${stats.linked} flat(s) ${APPLY ? 'linked' : 'would be linked'}, ` +
      `${stats.newCustomers} new customer(s), ${stats.newLogins} new login(s), ${stats.skipped} skipped.`
  );
  if (APPLY) await clearBuildingCaches([...touched.values()]);
  else if (stats.linked) console.log('Run again with --apply to write these changes.');

  await mongoose.disconnect();
};

run().catch(async (e) => {
  console.error('❌ Backfill failed:', e);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
