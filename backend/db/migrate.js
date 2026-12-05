const fs = require('fs');
const path = require('path');
const { pool, closePool } = require('../config/db');

const MIGRATIONS_DIR = path.join(__dirname, 'migrations');

async function runMigrations({ keepPoolOpen = false } = {}) {
  console.log('[Migrate] Checking and applying PostgreSQL migrations...');

  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version VARCHAR(255) PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  const { rows: appliedRows } = await pool.query('SELECT version FROM schema_migrations');
  const applied = new Set(appliedRows.map((r) => r.version));

  let appliedCount = 0;
  for (const file of files) {
    if (applied.has(file)) {
      console.log(`  [skip] ${file} (already applied)`);
      continue;
    }

    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [file]);
      await client.query('COMMIT');
      console.log(`  [applied] ${file}`);
      appliedCount++;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      console.error(`  [failed] ${file}:`, err.message);
      throw err;
    } finally {
      client.release();
    }
  }

  console.log(`[Migrate] Done. ${appliedCount} new migration(s) applied.`);
  if (!keepPoolOpen) {
    await closePool();
  }
}

if (require.main === module) {
  runMigrations({ keepPoolOpen: false })
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('[Migrate] Migration failed:', err.message);
      process.exit(1);
    });
}

module.exports = { runMigrations };
