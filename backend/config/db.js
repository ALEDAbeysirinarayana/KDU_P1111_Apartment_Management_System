const { Pool, types } = require('pg');
require('dotenv').config();

// Parse PostgreSQL INT8 (OID 20 - returned by COUNT(*), BIGINT, etc.) as JS integers
types.setTypeParser(20, (val) => (val === null ? null : parseInt(val, 10)));

// Keep PostgreSQL DATE (OID 1082) as 'YYYY-MM-DD' strings to prevent timezone day-shift
types.setTypeParser(1082, (val) => val);

function buildPoolConfig() {
  const connectionString = process.env.DATABASE_URL;

  const isLocalHost = (host = '') =>
    ['localhost', '127.0.0.1', '::1'].includes(host.toLowerCase());

  const shouldUseSsl = () => {
    if (process.env.DB_SSL === 'false') return false;
    if (process.env.DB_SSL === 'true') return true;
    if (connectionString) {
      return !connectionString.includes('localhost') && !connectionString.includes('127.0.0.1');
    }
    if (process.env.NODE_ENV === 'production') return true;
    return !isLocalHost(process.env.DB_HOST || process.env.PGHOST || 'localhost');
  };

  const sslConfig = shouldUseSsl()
    ? {
        rejectUnauthorized: process.env.DB_SSL_REJECT_UNAUTHORIZED === 'true',
        ...(process.env.DB_SSL_CA ? { ca: process.env.DB_SSL_CA } : {}),
      }
    : false;

  const baseOptions = {
    max: parseInt(process.env.DB_POOL_MAX, 10) || 10,
    idleTimeoutMillis: parseInt(process.env.DB_IDLE_TIMEOUT_MS, 10) || 30000,
    connectionTimeoutMillis: parseInt(process.env.DB_CONN_TIMEOUT_MS, 10) || 10000,
    ssl: sslConfig,
  };

  if (connectionString) {
    return {
      connectionString,
      ...baseOptions,
    };
  }

  return {
    host: process.env.DB_HOST || process.env.PGHOST || 'localhost',
    user: process.env.DB_USER || process.env.PGUSER || 'postgres',
    password: process.env.DB_PASSWORD || process.env.PGPASSWORD,
    database: process.env.DB_NAME || process.env.PGDATABASE || 'postgres',
    port: parseInt(process.env.DB_PORT || process.env.PGPORT, 10) || 5432,
    ...baseOptions,
  };
}

const pool = new Pool(buildPoolConfig());

pool.on('error', (err) => {
  console.error('[DB] Unexpected idle client error:', err.message);
});

const query = (text, params = []) => pool.query(text, params);

const getClient = () => pool.connect();

const withTransaction = async (callback) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await callback(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
};

const testConnection = async () => {
  const client = await pool.connect();
  try {
    await client.query('SELECT 1');
    console.log('[DB] PostgreSQL connected successfully.');
    return true;
  } finally {
    client.release();
  }
};

const closePool = async () => {
  await pool.end();
};

module.exports = {
  pool,
  query,
  getClient,
  withTransaction,
  testConnection,
  closePool,
};
