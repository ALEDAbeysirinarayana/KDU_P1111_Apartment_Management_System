const express = require('express');
const cors = require('cors');
require('dotenv').config();

const { pool, testConnection, closePool } = require('./config/db');
const { getJwtSecret } = require('./middleware/authMiddleware');
const { syncUserUnitAllocations } = require('./controllers/unitController');

const authRoutes = require('./routes/authRoutes');
const unitRoutes = require('./routes/unitRoutes');
const complaintRoutes = require('./routes/complaintRoutes');
const facilityRoutes = require('./routes/facilityRoutes');
const parkingRoutes = require('./routes/parkingRoutes');
const noticeRoutes = require('./routes/noticeRoutes');
const billRoutes = require('./routes/billRoutes');
const eventRoutes = require('./routes/eventRoutes');

const app = express();

// Hide Express fingerprint & set baseline security headers
app.disable('x-powered-by');
app.set('trust proxy', 1);

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// CORS — allow localhost in dev, configured Vercel frontend URL(s) in production
function normalizeOrigin(value) {
  const cleaned = String(value || '')
    .trim()
    .replace(/^['"]+|['"]+$/g, '')
    .replace(/\/+$/, '');
  if (!cleaned) return '';
  try {
    return new URL(cleaned).origin;
  } catch {
    return cleaned;
  }
}

const productionOrigins = [
  'https://kdu-p1111-apartment-management-syst.vercel.app',
];

const configuredOrigins = (process.env.FRONTEND_URL || '')
  .split(',')
  .map(normalizeOrigin)
  .filter(Boolean);

const devOrigins =
  process.env.NODE_ENV === 'production'
    ? []
    : ['http://localhost:5173', 'http://localhost:3000', 'http://localhost:4173'];

const allowedOrigins = new Set([...productionOrigins, ...devOrigins, ...configuredOrigins]);

const corsOptions = {
  origin: (origin, callback) => {
    // Allow server-to-server / health checks / curl without Origin header
    if (!origin) return callback(null, true);
    const normalized = normalizeOrigin(origin);
    if (allowedOrigins.has(normalized)) {
      return callback(null, true);
    }
    console.warn(
      `[CORS] Blocked origin: ${origin} | Allowed origins (${allowedOrigins.size}): ${[...allowedOrigins].join(', ') || '(none)'}`
    );
    const err = new Error('CORS policy: Origin not allowed');
    err.status = 403;
    return callback(err);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept'],
  optionsSuccessStatus: 204,
};

// Handle CORS and OPTIONS preflight before authentication and API routes
app.use(cors(corsOptions));
app.options('*', cors(corsOptions));

app.use(express.json({ limit: '1mb' }));

// Mount Routes
app.use('/api/auth', authRoutes);
app.use('/api/units', unitRoutes);
app.use('/api/complaints', complaintRoutes);
app.use('/api/facilities', facilityRoutes);
app.use('/api/parking', parkingRoutes);
app.use('/api/notices', noticeRoutes);
app.use('/api/bills', billRoutes);
app.use('/api/events', eventRoutes);

// Health check endpoint (verifies live PostgreSQL connectivity)
app.get('/api/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    return res.status(200).json({
      status: 'ok',
      database: 'connected',
      environment: process.env.NODE_ENV || 'development',
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    console.error('[Health] Database check failed:', err.message);
    return res.status(503).json({
      status: 'error',
      database: 'disconnected',
      timestamp: new Date().toISOString(),
    });
  }
});

// 404 fallback for unknown API routes
app.use('/api', (req, res) => {
  res.status(404).json({ message: 'API endpoint not found.' });
});

// Centralized error handler (never leaks stack traces or secrets in production)
app.use((err, req, res, next) => {
  // Handle PostgreSQL invalid integer input syntax cleanly as 400
  if (err.code === '22P02') {
    return res.status(400).json({ message: 'Invalid ID or input parameter format.' });
  }
  const status = err.status || (err.type === 'entity.parse.failed' ? 400 : 500);
  if (status >= 500) {
    console.error('[Error]', err.message);
  }
  const message =
    status >= 500 && process.env.NODE_ENV === 'production'
      ? 'Internal server error.'
      : err.message || 'Internal server error.';
  res.status(status).json({ message });
});

let server;

async function startServer() {
  try {
    // Fail fast in production if JWT_SECRET is missing or weak
    getJwtSecret();

    await testConnection();
    await syncUserUnitAllocations();

    const PORT = parseInt(process.env.PORT, 10) || 5000;
    const HOST = '0.0.0.0';

    server = app.listen(PORT, HOST, () => {
      console.log(`Server is running on http://${HOST}:${PORT} (${process.env.NODE_ENV || 'development'})`);
    });
  } catch (err) {
    console.error('[Startup] Failed to start server:', err.message);
    process.exit(1);
  }
}

async function shutdown(signal) {
  console.log(`\n[Shutdown] Received ${signal}. Closing HTTP server and DB pool...`);
  if (server) {
    server.close(async () => {
      try {
        await closePool();
        console.log('[Shutdown] Cleanly shut down.');
        process.exit(0);
      } catch (err) {
        console.error('[Shutdown] Error closing pool:', err.message);
        process.exit(1);
      }
    });
    // Force exit if connections hang beyond 10s
    setTimeout(() => process.exit(1), 10000).unref();
  } else {
    await closePool().catch(() => { });
    process.exit(0);
  }
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

if (require.main === module) {
  startServer();
}

module.exports = { app, startServer };
