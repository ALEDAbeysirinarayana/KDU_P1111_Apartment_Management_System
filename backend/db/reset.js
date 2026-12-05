const { closePool } = require('../config/db');
const readline = require('readline');

async function runReset() {
  if (process.env.NODE_ENV === 'production' && !process.argv.includes('--force-production')) {
    console.error('[Reset] Refusing to reset database when NODE_ENV=production.');
    process.exit(1);
  }

  if (process.env.CONFIRM_DB_RESET !== 'YES' && !process.argv.includes('--yes')) {
    console.error('[Reset] Safety guard: set CONFIRM_DB_RESET=YES or pass --yes to reset.');
    process.exit(1);
  }

  const { pool } = require('../config/db');
  const { runMigrations } = require('./migrate');

  console.log('[Reset] Dropping application tables in public schema...');
  await pool.query(`
    DROP TABLE IF EXISTS
      event_registrations,
      events,
      payment_transactions,
      bills,
      notices,
      facility_reservations,
      facilities,
      complaints,
      parking_management,
      units,
      users,
      schema_migrations
    CASCADE
  `);
  console.log('[Reset] Tables dropped. Re-applying schema migrations...');
  await runMigrations({ keepPoolOpen: true });
  await closePool();
  console.log('[Reset] Database reset complete.');
}

runReset()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('[Reset] Failed:', err.message);
    process.exit(1);
  });
