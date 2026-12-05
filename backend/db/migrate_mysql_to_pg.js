const fs = require('fs');
const path = require('path');
const { pool, withTransaction, closePool } = require('../config/db');
const { runMigrations } = require('./migrate');

const DEFAULT_BACKUP_PATH = path.join(__dirname, 'backups', 'mysql_backup_latest.json');

const TABLES_SEQUENCE_ORDER = [
  'users',
  'units',
  'parking_management',
  'complaints',
  'facilities',
  'facility_reservations',
  'notices',
  'bills',
  'payment_transactions',
  'events',
  'event_registrations',
];

function sanitizeDate(val) {
  if (!val) return null;
  if (typeof val === 'string') {
    if (val.startsWith('0000-00-00')) return null;
    return val;
  }
  return val;
}

async function migrateFromBackup(backupPath = DEFAULT_BACKUP_PATH) {
  if (!fs.existsSync(backupPath)) {
    throw new Error(
      `Backup file not found at ${backupPath}. Export MySQL data to JSON first before importing into PostgreSQL.`
    );
  }

  const backup = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
  const tables = backup.tables || {};

  console.log(`[DataMigrate] Loaded backup exported at ${backup.exportedAt} (source DB: ${backup.database})`);

  // Ensure schema exists first (non-destructive)
  await runMigrations({ keepPoolOpen: true });

  await withTransaction(async (client) => {
    // 1. Users (self-referencing owner_id -> insert owners/staff first, then tenants)
    const users = [...(tables.users || [])].sort((a, b) => {
      if (a.owner_id === null && b.owner_id !== null) return -1;
      if (a.owner_id !== null && b.owner_id === null) return 1;
      return a.id - b.id;
    });

    for (const u of users) {
      await client.query(
        `INSERT INTO users (
          id, email, password_hash, role, sub_role, status, owner_id, owner_approved,
          full_name, nic_or_passport, phone_number, building_name, unit_number,
          vehicle_number, relationship_to_owner, created_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,COALESCE($16::timestamptz, NOW()))
        ON CONFLICT (id) DO NOTHING`,
        [
          u.id,
          u.email,
          u.password_hash,
          u.role,
          u.sub_role || null,
          u.status || 'pending',
          u.owner_id || null,
          u.owner_approved ? 1 : 0,
          u.full_name || null,
          u.nic_or_passport || null,
          u.phone_number || null,
          u.building_name || null,
          u.unit_number || null,
          u.vehicle_number || null,
          u.relationship_to_owner || null,
          sanitizeDate(u.created_at),
        ]
      );
    }
    console.log(`  [users] processed ${users.length} rows`);

    // 2. Parking management (insert with unit_id = NULL first to break circular FK)
    const parking = tables.parking_management || [];
    for (const p of parking) {
      await client.query(
        `INSERT INTO parking_management (
          id, unit_id, slot_number, type, guest_date, visitor_name,
          visitor_vehicle, arrival_time, reason, status, created_at
        ) VALUES ($1, NULL, $2, $3, $4, $5, $6, $7, $8, $9, COALESCE($10::timestamptz, NOW()))
        ON CONFLICT (id) DO NOTHING`,
        [
          p.id,
          p.slot_number,
          p.type,
          sanitizeDate(p.guest_date),
          p.visitor_name || null,
          p.visitor_vehicle || null,
          p.arrival_time || null,
          p.reason || null,
          p.status || 'active',
          sanitizeDate(p.created_at),
        ]
      );
    }
    console.log(`  [parking_management] inserted ${parking.length} rows (phase 1)`);

    // 3. Units (references users + parking_management)
    const units = tables.units || [];
    for (const un of units) {
      await client.query(
        `INSERT INTO units (
          id, block_name, floor_number, unit_number, type, status,
          owner_id, tenant_id, parking_slot_id, created_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,COALESCE($10::timestamptz, NOW()))
        ON CONFLICT (id) DO NOTHING`,
        [
          un.id,
          un.block_name,
          un.floor_number,
          un.unit_number,
          un.type || '2BHK',
          un.status || 'vacant',
          un.owner_id || null,
          un.tenant_id || null,
          un.parking_slot_id || null,
          sanitizeDate(un.created_at),
        ]
      );
    }
    console.log(`  [units] processed ${units.length} rows`);

    // 4. Restore parking_management.unit_id links now that units exist
    let updatedParkingLinks = 0;
    for (const p of parking) {
      if (p.unit_id !== null && p.unit_id !== undefined) {
        await client.query('UPDATE parking_management SET unit_id = $1 WHERE id = $2', [p.unit_id, p.id]);
        updatedParkingLinks++;
      }
    }
    console.log(`  [parking_management] linked ${updatedParkingLinks} unit_id references (phase 2)`);

    // 5. Complaints
    const complaints = tables.complaints || [];
    for (const c of complaints) {
      await client.query(
        `INSERT INTO complaints (
          id, user_id, category, subject_title, description, priority, status, assigned_staff_id, created_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,COALESCE($9::timestamptz, NOW()))
        ON CONFLICT (id) DO NOTHING`,
        [
          c.id,
          c.user_id,
          c.category,
          c.subject_title || null,
          c.description,
          c.priority || 'medium',
          c.status || 'pending',
          c.assigned_staff_id || null,
          sanitizeDate(c.created_at),
        ]
      );
    }
    console.log(`  [complaints] processed ${complaints.length} rows`);

    // 6. Facilities
    const facilities = tables.facilities || [];
    for (const f of facilities) {
      await client.query(
        `INSERT INTO facilities (
          id, facility_id, name, description, capacity, status, created_at
        ) VALUES ($1,$2,$3,$4,$5,$6,COALESCE($7::timestamptz, NOW()))
        ON CONFLICT (id) DO NOTHING`,
        [
          f.id,
          f.facility_id,
          f.name,
          f.description || null,
          f.capacity ?? 10,
          f.status || 'available',
          sanitizeDate(f.created_at),
        ]
      );
    }
    console.log(`  [facilities] processed ${facilities.length} rows`);

    // 7. Facility reservations
    const reservations = tables.facility_reservations || [];
    for (const fr of reservations) {
      await client.query(
        `INSERT INTO facility_reservations (
          id, user_id, facility_name, date, purpose, participants, notes, time_slot, status, created_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,COALESCE($10::timestamptz, NOW()))
        ON CONFLICT (id) DO NOTHING`,
        [
          fr.id,
          fr.user_id,
          fr.facility_name,
          sanitizeDate(fr.date),
          fr.purpose || null,
          fr.participants ?? 1,
          fr.notes || null,
          fr.time_slot || null,
          fr.status || 'pending',
          sanitizeDate(fr.created_at),
        ]
      );
    }
    console.log(`  [facility_reservations] processed ${reservations.length} rows`);

    // 8. Notices
    const notices = tables.notices || [];
    for (const n of notices) {
      await client.query(
        `INSERT INTO notices (
          id, notice_id, title, content, category, created_by, expiry_date, priority, audience, status, created_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,COALESCE($11::timestamptz, NOW()))
        ON CONFLICT (id) DO NOTHING`,
        [
          n.id,
          n.notice_id || null,
          n.title,
          n.content,
          n.category || 'Other',
          n.created_by,
          sanitizeDate(n.expiry_date),
          n.priority || 'low',
          n.audience || 'All Residents',
          n.status || 'published',
          sanitizeDate(n.created_at),
        ]
      );
    }
    console.log(`  [notices] processed ${notices.length} rows`);

    // 9. Bills
    const bills = tables.bills || [];
    for (const b of bills) {
      await client.query(
        `INSERT INTO bills (
          id, invoice_id, unit_id, amount, description, due_date, status, payment_method, paid_at, created_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,COALESCE($10::timestamptz, NOW()))
        ON CONFLICT (id) DO NOTHING`,
        [
          b.id,
          b.invoice_id || null,
          b.unit_id,
          b.amount,
          b.description,
          sanitizeDate(b.due_date),
          b.status || 'unpaid',
          b.payment_method || 'Bank Transfer',
          sanitizeDate(b.paid_at),
          sanitizeDate(b.created_at),
        ]
      );
    }
    console.log(`  [bills] processed ${bills.length} rows`);

    // 10. Payment transactions
    const transactions = tables.payment_transactions || [];
    for (const pt of transactions) {
      await client.query(
        `INSERT INTO payment_transactions (
          id, transaction_id, bill_id, unit_id, user_id, amount, method, status, notes, created_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,COALESCE($10::timestamptz, NOW()))
        ON CONFLICT (id) DO NOTHING`,
        [
          pt.id,
          pt.transaction_id,
          pt.bill_id,
          pt.unit_id,
          pt.user_id,
          pt.amount,
          pt.method || 'Bank Transfer',
          pt.status || 'successful',
          pt.notes || null,
          sanitizeDate(pt.created_at),
        ]
      );
    }
    console.log(`  [payment_transactions] processed ${transactions.length} rows`);

    // 11. Events
    const events = tables.events || [];
    for (const ev of events) {
      await client.query(
        `INSERT INTO events (
          id, event_id, name, type, date, time, location, status, created_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,COALESCE($9::timestamptz, NOW()))
        ON CONFLICT (id) DO NOTHING`,
        [
          ev.id,
          ev.event_id,
          ev.name,
          ev.type,
          sanitizeDate(ev.date),
          ev.time,
          ev.location,
          ev.status || 'Upcoming',
          sanitizeDate(ev.created_at),
        ]
      );
    }
    console.log(`  [events] processed ${events.length} rows`);

    // 12. Event registrations
    const eventRegs = tables.event_registrations || [];
    for (const er of eventRegs) {
      await client.query(
        `INSERT INTO event_registrations (
          id, reg_id, event_id, user_id, attendance, created_at
        ) VALUES ($1,$2,$3,$4,$5,COALESCE($6::timestamptz, NOW()))
        ON CONFLICT (id) DO NOTHING`,
        [
          er.id,
          er.reg_id,
          er.event_id,
          er.user_id,
          er.attendance || 'registered',
          sanitizeDate(er.created_at),
        ]
      );
    }
    console.log(`  [event_registrations] processed ${eventRegs.length} rows`);

    // 13. Synchronize all identity sequences so future INSERTs get MAX(id)+1
    console.log('[DataMigrate] Synchronizing PostgreSQL identity sequences...');
    for (const table of TABLES_SEQUENCE_ORDER) {
      await client.query(
        `SELECT setval(
          pg_get_serial_sequence($1, 'id'),
          COALESCE((SELECT MAX(id) FROM ${table}), 1),
          (SELECT COUNT(*) > 0 FROM ${table})
        )`,
        [table]
      );
    }
  });

  // 14. Verification: compare row counts and check integrity
  console.log('\n[DataMigrate] Verifying table row counts...');
  let mismatch = false;
  for (const table of TABLES_SEQUENCE_ORDER) {
    const expected = (tables[table] || []).length;
    const { rows } = await pool.query(`SELECT COUNT(*) AS count FROM ${table}`);
    const actual = rows[0].count;
    const ok = actual >= expected;
    if (!ok) mismatch = true;
    console.log(`  ${table.padEnd(24)} expected >= ${String(expected).padStart(3)} | actual = ${actual} ${ok ? 'OK' : 'MISMATCH'}`);
  }

  if (mismatch) {
    throw new Error('Row count verification failed after migration!');
  }

  console.log('\n[DataMigrate] MySQL-to-PostgreSQL data migration verified successfully!');
  await closePool();
}

if (require.main === module) {
  const argIdx = process.argv.indexOf('--backup');
  const backupPath = argIdx !== -1 && process.argv[argIdx + 1]
    ? path.resolve(process.argv[argIdx + 1])
    : DEFAULT_BACKUP_PATH;

  migrateFromBackup(backupPath)
    .then(() => process.exit(0))
    .catch(async (err) => {
      console.error('[DataMigrate] Failed:', err);
      await closePool().catch(() => {});
      process.exit(1);
    });
}

module.exports = { migrateFromBackup };
