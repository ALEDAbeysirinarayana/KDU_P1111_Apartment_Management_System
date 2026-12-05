# Production Deployment, PostgreSQL Migration & Security Guide

This guide covers the complete **MySQL → Supabase PostgreSQL** migration and production deployment for the **Apartment Management System (AMS)** on **Render (Backend)**, **Vercel (Frontend)**, and **Supabase (PostgreSQL)**.

---

## 1. Architecture Overview

- **Frontend (Vercel):** React 19 + Vite SPA (`frontend/`), communicating with Express via `VITE_API_URL`.
- **Backend (Render):** Express.js REST API (`backend/`), connecting to Supabase PostgreSQL via `pg` connection pool (`DATABASE_URL`).
- **Database (Supabase PostgreSQL):** 11 relational tables + `schema_migrations`, secured with Row Level Security (RLS) so public Supabase PostgREST keys cannot directly access tables.

---

## 2. Supabase PostgreSQL Connection (IPv4 / Render Compatibility)

Render Web Services use IPv4 outbound networking, whereas Supabase's direct connection host (`db.<ref>.supabase.co:5432`) resolves to IPv6 by default.

**Use the Supabase Supavisor Session Pooler** for persistent Express/Node.js servers:

- **Host:** `aws-0-<region>.pooler.supabase.com` (for this project: `aws-0-ap-northeast-1.pooler.supabase.com`)
- **Port:** `5432` (Session mode — supports `pg.Pool`, parameterized queries, and multi-statement transactions)
- **User:** `postgres.<project_ref>`
- **Database:** `postgres`
- **SSL:** Enabled (`DB_SSL=true`, `DB_SSL_REJECT_UNAUTHORIZED=false`)

Example format:
```env
DATABASE_URL=postgresql://postgres.<PROJECT_REF>:<URL_ENCODED_PASSWORD>@aws-0-ap-northeast-1.pooler.supabase.com:5432/postgres
```

---

## 3. Database Migrations & Data Migration Commands

All destructive `DROP TABLE` statements have been removed from production migrations and isolated in `backend/db/reset.js` (development-only with confirmation guards).

### Schema Migrations (Non-Destructive)
```bash
cd backend
npm run migrate
```
Applies versioned SQL files from `backend/db/migrations/` inside transactions and records versions in `schema_migrations`:
- `001_initial_schema.sql` — Creates all 11 tables, constraints, indexes, and circular `units ↔ parking_management` deferrable foreign key.
- `002_supabase_rls_security.sql` — Enables Row Level Security on all tables and revokes direct `anon`/`authenticated` PostgREST privileges.

### Fresh Demo Seeding (Idempotent)
```bash
cd backend
npm run seed
```
Runs pending migrations first, then inserts demo users, 66 parking slots, 60 units, 8 facilities, events, notices, complaints, bills, and payment transactions **only if tables are empty**.

### Migrating Existing MySQL Data
1. Export existing MySQL tables into `backend/db/backups/mysql_backup_latest.json` (gitignored).
2. Run:
   ```bash
   cd backend
   npm run migrate:data
   ```
   This script:
   - Applies PostgreSQL schema migrations safely.
   - Imports records in foreign-key-safe order (resolving self-referencing `users.owner_id` and circular `units ↔ parking_management`).
   - Preserves original IDs, bcrypt password hashes, timestamps, invoices, and payment histories.
   - Synchronizes all PostgreSQL identity sequences (`setval`) to `MAX(id)`.
   - Verifies row counts for every table.

### Rollback Procedure
- **Database schema/data rollback:** Restore from the verified MySQL JSON backup (`backend/db/backups/mysql_backup_latest.json`) or Supabase Point-in-Time / daily backup, or run `CONFIRM_DB_RESET=YES npm run db:reset` in a non-production environment before re-importing.
- **Application rollback:** Revert to the previous Render deploy / Vercel deployment or check out the previous commit on `main`.

---

## 4. Deploying Backend to Render

1. Create a new **Web Service** on [Render](https://render.com) connected to the GitHub repository (or use the root `render.yaml` Blueprint).
2. Configure:
   - **Root Directory:** `backend`
   - **Build Command:** `npm ci --omit=dev`
   - **Start Command:** `npm start`
   - **Health Check Path:** `/api/health`
3. Set Environment Variables in Render Dashboard:

| Variable | Required | Example / Notes |
|---|---|---|
| `NODE_ENV` | Yes | `production` |
| `DATABASE_URL` | Yes | Supabase Supavisor Session Pooler URI (port 5432) |
| `DB_SSL` | Yes | `true` |
| `DB_SSL_REJECT_UNAUTHORIZED` | Yes | `false` |
| `JWT_SECRET` | Yes | Random secret ≥ 32 chars (server fails fast in prod if missing) |
| `FRONTEND_URL` | Yes | Your exact Vercel URL, e.g. `https://your-app.vercel.app` |
| `EMAIL_USER` | Optional | Gmail address for Nodemailer notifications |
| `EMAIL_PASS` | Optional | Gmail App Password |
| `ENABLE_DEMO_CREDENTIALS` | Yes | `false` (disables `/api/auth/credentials` in production) |

> Do **not** hardcode `PORT`; Render injects `PORT` automatically at runtime and `server.js` binds to `0.0.0.0:$PORT`.

---

## 5. Deploying Frontend to Vercel

1. Import the GitHub repository into [Vercel](https://vercel.com).
2. Configure:
   - **Root Directory:** `frontend`
   - **Framework Preset:** `Vite`
   - **Build Command:** `npm run build`
   - **Output Directory:** `dist`
3. Set Environment Variables in Vercel:

| Variable | Required | Example / Notes |
|---|---|---|
| `VITE_API_URL` | Yes | `https://your-render-service.onrender.com/api` |
| `VITE_ENABLE_DEMO_CREDENTIALS` | Optional | `false` (hides test credentials shortcut in production) |

4. `frontend/vercel.json` is already configured with SPA fallback rewrites so refreshing routes like `/dashboard`, `/login`, and `/register` never returns 404.
5. Copy your final Vercel URL and set it as `FRONTEND_URL` in Render (redeploy Render if changed) so CORS allows your Vercel origin.

---

## 6. Security Review & Hardening Summary

1. **Suspended Account Enforcement:** `login` now blocks `suspended` (and any non-`approved`) users, and `verifyToken` checks live user status in PostgreSQL on every authenticated request so suspended accounts cannot reuse previously issued JWTs.
2. **Removed Weak JWT Fallback in Production:** `getJwtSecret()` throws a fatal startup error in `NODE_ENV=production` if `JWT_SECRET` is missing or shorter than 16 characters.
3. **Demo Credentials Protection:** `GET /api/auth/credentials` returns `403` when `NODE_ENV=production` (unless `ENABLE_DEMO_CREDENTIALS=true`), and the frontend hides `/credentials` shortcuts in production builds.
4. **Backend Staff Sub-Role RBAC (`admin_staff` vs `senior_manager`):** Added `authorizeStaffPermission(page, action)` middleware and controller checks matching frontend RBAC rules (blocking `admin_staff` from creating admins, rejecting approvals, creating units/bills, or editing complaints, and blocking non-admins from deleting records or creating admins).
5. **Parameterized SQL Queries:** Eliminated all `pool.escape()` string interpolations; every SQL query uses `$1, $2, ...` positional parameters.
6. **Atomic Transactions:** Wrapped unit allocation (`allocateUnit`), bill creation, bill payment (`payBill`), bill deletion, reservation approval, and guest parking approval in `BEGIN ... COMMIT` transactions with `SELECT ... FOR UPDATE` row locking where needed.
7. **Supabase Row Level Security (RLS):** Enabled RLS on all public tables and revoked `anon`/`authenticated` PostgREST access so database access is restricted to the Express backend.
8. **CORS, Payload & Header Hardening:** Disabled `x-powered-by`, added `nosniff`/`DENY` headers, enforced `1mb` JSON limit, restricted CORS to configured origins, and sanitized 500 error responses in production.

---

## 7. Troubleshooting

- **`ENOTFOUND` or IPv6 timeout on Render → Supabase:** Verify `DATABASE_URL` uses the **Session Pooler** hostname (`aws-0-<region>.pooler.supabase.com:5432`) with username `postgres.<project_ref>`, not the direct IPv6 `db.<ref>.supabase.co` host.
- **CORS blocked in browser:** Ensure `FRONTEND_URL` in Render matches your exact Vercel origin (including `https://`, with no trailing slash). Comma-separated values are supported for preview + production URLs.
- **Render cold start:** On Render's free tier, the service spins down after 15 minutes of inactivity; the first request may take ~30 seconds.
- **Database sequence out of sync (`duplicate key value violates unique constraint`):** Run `npm run migrate:data` or reset sequence via `setval(pg_get_serial_sequence('<table>', 'id'), MAX(id))`.
