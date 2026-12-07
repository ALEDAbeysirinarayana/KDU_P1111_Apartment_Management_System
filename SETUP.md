# Apartment Management System (AMS) Setup Guide

Follow this step-by-step guide to configure and run the Apartment Management System (AMS) locally or deploy it with **Supabase PostgreSQL**, **Render**, and **Vercel**.

---

## 1. Prerequisites

- **Node.js** (v20.x or higher recommended) -> [Download Node.js](https://nodejs.org)
- **Git** -> [Download Git](https://git-scm.com)
- **Supabase Account / PostgreSQL Database** -> [Supabase](https://supabase.com)

---

## 2. Configuration & Environment Variables

### Backend Configuration
1. Navigate to the `backend` directory and copy the template:
   ```bash
   cd backend
   cp .env.example .env
   ```
2. Edit `backend/.env` with your Supabase PostgreSQL Session Pooler connection string and secrets:
   ```env
   NODE_ENV=development
   PORT=5000
   DATABASE_URL=postgresql://postgres.<PROJECT_REF>:<PASSWORD>@aws-0-ap-northeast-2.pooler.supabase.com:5432/postgres
   DB_SSL=true
   DB_SSL_REJECT_UNAUTHORIZED=false
   JWT_SECRET=choose_any_secure_random_secret_min_32_chars
   FRONTEND_URL=http://localhost:5173
   EMAIL_USER=your_email@gmail.com
   EMAIL_PASS=your_gmail_app_password
   ENABLE_DEMO_CREDENTIALS=true
   ```

### Frontend Configuration
Copy `frontend/.env.example` to `frontend/.env`:
```env
VITE_API_URL=http://localhost:5000/api
```

---

## 3. Database Migration and Seeding

1. Install backend dependencies:
   ```bash
   cd backend
   npm install
   ```
2. Apply versioned, non-destructive PostgreSQL schema migrations (`001_initial_schema.sql` & `002_supabase_rls_security.sql`):
   ```bash
   npm run migrate
   ```
3. Seed demo data safely (idempotent — only populates empty tables):
   ```bash
   npm run seed
   ```
   *(If migrating an existing MySQL backup JSON, run `npm run migrate:data` instead.)*

---

## 4. Run the Development Servers

### Start Backend API Server
```bash
cd backend
npm run dev
```
The API will run on `http://localhost:5000` (health check at `/api/health`).

### Start Frontend Dev Server
```bash
cd frontend
npm install
npm run dev
```
Open `http://localhost:5173` in your browser.

---

## 5. Automated Testing & Verification

Run the PostgreSQL + API integration & RBAC test suite:
```bash
cd backend
npm test
```

Run frontend production build:
```bash
cd frontend
npm run build
```

For full production deployment instructions on **Render** and **Vercel**, see [`DEPLOYMENT.md`](./DEPLOYMENT.md).
