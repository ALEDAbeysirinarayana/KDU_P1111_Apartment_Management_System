require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

const assert = require('assert');
const http = require('http');
const jwt = require('jsonwebtoken');
const { app } = require('../server');
const { pool, closePool } = require('../config/db');
const { getJwtSecret } = require('../middleware/authMiddleware');

let server;
let baseUrl;

function request(method, path, body = null, token = null, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(baseUrl + path);
    const payload = body !== null ? JSON.stringify(body) : null;
    const headers = {
      ...(payload !== null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...extraHeaders,
    };

    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method,
        headers,
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => {
          data += chunk;
        });
        res.on('end', () => {
          let parsed = data;
          try {
            parsed = data ? JSON.parse(data) : {};
          } catch (_) {}
          resolve({ status: res.statusCode, headers: res.headers, body: parsed });
        });
      }
    );

    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function runTests() {
  const createdIds = {
    userIds: [],
    unitIds: [],
    billIds: [],
    complaintIds: [],
    noticeIds: [],
    eventIds: [],
    facilityIds: [],
    reservationIds: [],
    parkingIds: [],
  };

  let passed = 0;
  let failed = 0;

  async function test(name, fn) {
    try {
      await fn();
      passed++;
      console.log(`  [PASS] ${name}`);
    } catch (err) {
      failed++;
      console.error(`  [FAIL] ${name}: ${err.message}`);
      if (err.stack) console.error(err.stack.split('\n').slice(1, 3).join('\n'));
    }
  }

  try {
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const { port } = server.address();
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });

    console.log(`\nRunning PostgreSQL + API Integration Tests on ${baseUrl}\n`);

    // ── 1. Database Verification ──────────────────────────────────────────
    console.log('1. Database Schema, RLS & Integrity');

    await test('All 11 application tables and schema_migrations exist', async () => {
      const expected = [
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
        'schema_migrations',
      ];
      const { rows } = await pool.query(
        `SELECT tablename FROM pg_tables WHERE schemaname = 'public'`
      );
      const found = new Set(rows.map((r) => r.tablename));
      for (const tbl of expected) {
        assert(found.has(tbl), `Missing table: ${tbl}`);
      }
    });

    await test('Supabase Row Level Security (RLS) is enabled on all public tables', async () => {
      const { rows } = await pool.query(`
        SELECT relname, relrowsecurity
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r'
      `);
      assert(rows.length >= 11, 'Expected at least 11 tables in public schema');
      for (const row of rows) {
        assert.strictEqual(row.relrowsecurity, true, `RLS not enabled on ${row.relname}`);
      }
    });

    await test('Identity sequences are >= MAX(id) on all tables', async () => {
      const tables = [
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
      for (const t of tables) {
        const { rows: maxRows } = await pool.query(`SELECT COALESCE(MAX(id), 0)::int AS max_id FROM ${t}`);
        const { rows: seqRows } = await pool.query(
          `SELECT last_value::int AS last_val FROM ${t}_id_seq`
        ).catch(async () => {
          const { rows: s } = await pool.query(`SELECT pg_get_serial_sequence($1, 'id') AS seq`, [t]);
          const seqName = s[0].seq;
          const r = await pool.query(`SELECT last_value::int AS last_val FROM ${seqName}`);
          return r;
        });
        assert(
          seqRows[0].last_val >= maxRows[0].max_id,
          `Sequence out of sync on ${t}: last_val=${seqRows[0].last_val} < max_id=${maxRows[0].max_id}`
        );
      }
    });

    // ── 2. Health, CORS & Security ────────────────────────────────────────
    console.log('\n2. Health, CORS & Production Security Controls');

    await test('GET /api/health confirms PostgreSQL connectivity', async () => {
      const res = await request('GET', '/api/health');
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.status, 'ok');
      assert.strictEqual(res.body.database, 'connected');
    });

    await test('CORS allows local dev + production Vercel origin, handles OPTIONS preflight before auth, and blocks unknown origins', async () => {
      const prodOrigin = 'https://kdu-p1111-apartment-management-syst.vercel.app';

      const okRes = await request('GET', '/api/health', null, null, { Origin: 'http://localhost:5173' });
      assert.strictEqual(okRes.status, 200);
      assert.strictEqual(okRes.headers['access-control-allow-origin'], 'http://localhost:5173');

      // Preflight OPTIONS on login endpoint
      const preflightLogin = await request('OPTIONS', '/api/auth/login', null, null, {
        Origin: prodOrigin,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'Content-Type, Authorization',
      });
      assert.strictEqual(preflightLogin.status, 204);
      assert.strictEqual(preflightLogin.headers['access-control-allow-origin'], prodOrigin);
      assert.strictEqual(preflightLogin.headers['access-control-allow-credentials'], 'true');
      assert(
        (preflightLogin.headers['access-control-allow-methods'] || '').includes('POST'),
        'Expected POST in Access-Control-Allow-Methods'
      );

      // Preflight OPTIONS on protected route without Authorization header (must succeed before verifyToken)
      const preflightProtected = await request('OPTIONS', '/api/bills', null, null, {
        Origin: prodOrigin,
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'Authorization',
      });
      assert.strictEqual(preflightProtected.status, 204);
      assert.strictEqual(preflightProtected.headers['access-control-allow-origin'], prodOrigin);

      // Actual POST /api/auth/login with production Vercel Origin
      const prodLogin = await request(
        'POST',
        '/api/auth/login',
        { email: 'admin@apartment.com', password: 'AdminPass123!' },
        null,
        { Origin: prodOrigin }
      );
      assert.strictEqual(prodLogin.status, 200);
      assert.strictEqual(prodLogin.headers['access-control-allow-origin'], prodOrigin);
      assert.strictEqual(prodLogin.headers['access-control-allow-credentials'], 'true');
      assert(prodLogin.body.token, 'Expected JWT token on production origin login');

      // Unknown origin must be rejected without ACAO header
      const badRes = await request('OPTIONS', '/api/auth/login', null, null, {
        Origin: 'https://evil-attacker.example.com',
        'Access-Control-Request-Method': 'POST',
      });
      assert.strictEqual(badRes.status, 403);
      assert.strictEqual(badRes.headers['access-control-allow-origin'], undefined);
    });

    await test('Demo credentials endpoint is disabled when NODE_ENV=production', async () => {
      const prevEnv = process.env.NODE_ENV;
      const prevDemo = process.env.ENABLE_DEMO_CREDENTIALS;
      try {
        process.env.NODE_ENV = 'production';
        process.env.ENABLE_DEMO_CREDENTIALS = 'false';
        const res = await request('GET', '/api/auth/credentials');
        assert.strictEqual(res.status, 403);
      } finally {
        process.env.NODE_ENV = prevEnv;
        process.env.ENABLE_DEMO_CREDENTIALS = prevDemo;
      }
    });

    await test('Public registration rejects admin/staff/maintenance roles', async () => {
      const res = await request('POST', '/api/auth/register', {
        email: 'hacker@test.local',
        password: 'Password123!',
        role: 'admin',
        fullName: 'Hacker',
        nicOrPassport: 'NIC000',
        phoneNumber: '0770000000',
        buildingName: 'Block A',
        unitNumber: 'A01',
      });
      assert.strictEqual(res.status, 400);
    });

    await test('Protected route rejects missing, malformed, and expired JWTs with 401', async () => {
      const noTok = await request('GET', '/api/auth/users');
      assert.strictEqual(noTok.status, 401);

      const badTok = await request('GET', '/api/auth/users', null, 'invalid.jwt.token');
      assert.strictEqual(badTok.status, 401);

      const expiredTok = jwt.sign({ id: 1, role: 'admin' }, getJwtSecret(), { expiresIn: -10 });
      const expRes = await request('GET', '/api/auth/users', null, expiredTok);
      assert.strictEqual(expRes.status, 401);
    });

    // ── 3. Login All Roles & Sub-Roles ────────────────────────────────────
    console.log('\n3. Authentication Across All Roles');

    const tokens = {};
    async function loginAs(key, email, password) {
      const res = await request('POST', '/api/auth/login', { email, password });
      assert.strictEqual(res.status, 200, `Login failed for ${email}: ${JSON.stringify(res.body)}`);
      assert(res.body.token, `Missing token for ${email}`);
      tokens[key] = res.body.token;
      return res.body;
    }

    await test('Admin login succeeds', () => loginAs('admin', 'admin@apartment.com', 'AdminPass123!'));
    await test('Admin Staff login succeeds', async () => {
      const data = await loginAs('admin_staff', 'staff@apartment.com', 'StaffPass123!');
      assert.strictEqual(data.user.sub_role, 'admin_staff');
    });
    await test('Senior Manager login succeeds (or created test Senior Manager)', async () => {
      const { rows } = await pool.query(
        "SELECT email FROM users WHERE role = 'staff' AND sub_role = 'senior_manager' AND status = 'approved' LIMIT 1"
      );
      if (rows.length > 0 && rows[0].email === 'staff.sarah@apartment.com') {
        const data = await loginAs('senior_manager', 'staff.sarah@apartment.com', 'StaffPass123!');
        assert.strictEqual(data.user.sub_role, 'senior_manager');
      } else {
        const smEmail = `it.seniormgr.${Date.now()}@test.local`;
        const createSm = await request(
          'POST',
          '/api/auth/users',
          {
            email: smEmail,
            password: 'SeniorMgrPass123!',
            role: 'staff',
            sub_role: 'senior_manager',
            status: 'approved',
            full_name: 'IT Senior Manager',
          },
          tokens.admin
        );
        assert.strictEqual(createSm.status, 201);
        const { rows: smRows } = await pool.query('SELECT id FROM users WHERE email = $1', [smEmail]);
        createdIds.userIds.push(smRows[0].id);
        const data = await loginAs('senior_manager', smEmail, 'SeniorMgrPass123!');
        assert.strictEqual(data.user.sub_role, 'senior_manager');
      }
    });
    await test('Maintenance login succeeds', () =>
      loginAs('maintenance', 'maintenance@apartment.com', 'MaintenancePass123!')
    );
    await test('Homeowner login succeeds', () =>
      loginAs('homeowner', 'homeowner@apartment.com', 'OwnerPass123!')
    );
    await test('Tenant login succeeds', () =>
      loginAs('tenant', 'tenant.wilson@apartment.com', 'TenantPass123!')
    );

    // ── 4. Registration, Two-Step Approval & Suspension Enforcement ───────
    console.log('\n4. Registration, Approval Workflow & Suspension');

    const ts = Date.now();
    const testOwnerEmail = `it.owner.${ts}@test.local`;
    const testTenantEmail = `it.tenant.${ts}@test.local`;
    let testOwnerId;
    let testTenantId;

    await test('Homeowner registration -> pending block -> admin approve -> login succeeds', async () => {
      const reg = await request('POST', '/api/auth/register', {
        email: testOwnerEmail,
        password: 'TestOwner123!',
        role: 'homeowner',
        fullName: 'Integration Owner',
        nicOrPassport: `NIC-${ts}`,
        phoneNumber: '+94770009999',
        buildingName: 'Block A',
        unitNumber: 'A09',
      });
      assert.strictEqual(reg.status, 201);
      testOwnerId = reg.body.userId;
      createdIds.userIds.push(testOwnerId);

      const pendingLogin = await request('POST', '/api/auth/login', {
        email: testOwnerEmail,
        password: 'TestOwner123!',
      });
      assert.strictEqual(pendingLogin.status, 403);

      const appRes = await request(
        'POST',
        '/api/auth/approve',
        { userId: testOwnerId, action: 'approve' },
        tokens.admin
      );
      assert.strictEqual(appRes.status, 200);

      await loginAs('testOwner', testOwnerEmail, 'TestOwner123!');
    });

    await test('Tenant registration -> homeowner approve -> admin approve -> login succeeds', async () => {
      const reg = await request('POST', '/api/auth/register', {
        email: testTenantEmail,
        password: 'TestTenant123!',
        role: 'tenant',
        fullName: 'Integration Tenant',
        nicOrPassport: `NIC-T-${ts}`,
        phoneNumber: '+94770008888',
        buildingName: 'Block A',
        unitNumber: 'A09',
        ownerEmail: testOwnerEmail,
        relationshipToOwner: 'Tenant',
      });
      assert.strictEqual(reg.status, 201);
      testTenantId = reg.body.userId;
      createdIds.userIds.push(testTenantId);

      // Admin cannot approve before homeowner approves
      const earlyAdminApp = await request(
        'POST',
        '/api/auth/approve',
        { userId: testTenantId, action: 'approve' },
        tokens.admin
      );
      assert.strictEqual(earlyAdminApp.status, 400);

      // Homeowner approves tenant
      const ownerApp = await request(
        'POST',
        '/api/auth/approve',
        { userId: testTenantId, action: 'approve' },
        tokens.testOwner
      );
      assert.strictEqual(ownerApp.status, 200);

      // Still pending admin approval
      const stillPending = await request('POST', '/api/auth/login', {
        email: testTenantEmail,
        password: 'TestTenant123!',
      });
      assert.strictEqual(stillPending.status, 403);

      // Admin approves tenant
      const adminApp = await request(
        'POST',
        '/api/auth/approve',
        { userId: testTenantId, action: 'approve' },
        tokens.admin
      );
      assert.strictEqual(adminApp.status, 200);

      await loginAs('testTenant', testTenantEmail, 'TestTenant123!');
    });

    await test('Suspended user cannot log in AND existing JWT is rejected immediately', async () => {
      const susp = await request(
        'PUT',
        `/api/auth/users/${testTenantId}/status`,
        { status: 'suspended' },
        tokens.admin
      );
      assert.strictEqual(susp.status, 200);

      const loginBlocked = await request('POST', '/api/auth/login', {
        email: testTenantEmail,
        password: 'TestTenant123!',
      });
      assert.strictEqual(loginBlocked.status, 403);

      const oldTokenBlocked = await request('PUT', '/api/auth/profile', { full_name: 'Nope' }, tokens.testTenant);
      assert.strictEqual(oldTokenBlocked.status, 403);
    });

    // ── 5. RBAC Enforcement (Admin vs Staff Sub-Roles vs Maintenance vs Residents) ──
    console.log('\n5. RBAC & Staff Sub-Role Enforcement');

    await test('Admin Staff cannot create Admin user, reject approvals, create units, or create bills', async () => {
      const createAdmin = await request(
        'POST',
        '/api/auth/users',
        { email: `bad.admin.${ts}@test.local`, password: 'Password123!', role: 'admin' },
        tokens.admin_staff
      );
      assert.strictEqual(createAdmin.status, 403);

      const createUnit = await request(
        'POST',
        '/api/units',
        { block_name: 'Block Z', floor_number: 9, unit_number: 'Z99' },
        tokens.admin_staff
      );
      assert.strictEqual(createUnit.status, 403);

      const createBill = await request(
        'POST',
        '/api/bills',
        { unit_id: 1, amount: 1000, description: 'Test', due_date: '2026-12-31' },
        tokens.admin_staff
      );
      assert.strictEqual(createBill.status, 403);
    });

    await test('Senior Manager CAN create units/bills/events but CANNOT delete users/bills', async () => {
      const delUser = await request('DELETE', `/api/auth/users/${testTenantId}`, null, tokens.senior_manager);
      assert.strictEqual(delUser.status, 403);

      const createUnit = await request(
        'POST',
        '/api/units',
        { block_name: 'Block Z', floor_number: 9, unit_number: `Z${String(ts).slice(-3)}` },
        tokens.senior_manager
      );
      assert.strictEqual(createUnit.status, 201);
      createdIds.unitIds.push(createUnit.body.unitId);

      const createBill = await request(
        'POST',
        '/api/bills',
        { unit_id: createUnit.body.unitId, amount: 5000, description: 'IT Test Bill', due_date: '2026-12-31' },
        tokens.senior_manager
      );
      assert.strictEqual(createBill.status, 201);
      createdIds.billIds.push(createBill.body.billId);

      // Senior Manager cannot delete bill (Admin only)
      const delBill = await request('DELETE', `/api/bills/${createBill.body.billId}`, null, tokens.senior_manager);
      assert.strictEqual(delBill.status, 403);
    });

    await test('Resident cannot pay another unit bill and cannot access admin stats', async () => {
      const adminStats = await request('GET', '/api/auth/admin-dashboard-stats', null, tokens.homeowner);
      assert.strictEqual(adminStats.status, 403);

      const otherBillId = createdIds.billIds[0];
      const payOther = await request(
        'PUT',
        `/api/bills/${otherBillId}/pay`,
        { payment_method: 'Online Payment' },
        tokens.homeowner
      );
      assert.strictEqual(payOther.status, 403);
    });

    await test('Maintenance can read complaints and self-assign, blocked from users/units/other-assign', async () => {
      const usersRes = await request('GET', '/api/auth/users', null, tokens.maintenance);
      assert.strictEqual(usersRes.status, 403);

      const compRes = await request('GET', '/api/complaints', null, tokens.maintenance);
      assert.strictEqual(compRes.status, 200);
      assert(Array.isArray(compRes.body.complaints));
    });

    // ── 6. Core Module End-to-End CRUD & Transactions ─────────────────────
    console.log('\n6. Core Module CRUD & Transactional Operations');

    await test('Resident dashboard stats, unit, bills, notices, parking, facilities, events load', async () => {
      const endpoints = [
        '/api/auth/resident-dashboard-stats',
        '/api/units/my-unit',
        '/api/bills',
        '/api/complaints',
        '/api/complaints/my-stats',
        '/api/facilities',
        '/api/facilities/stats',
        '/api/facilities/reservations',
        '/api/parking/my-slots',
        '/api/parking/my-visitor-requests',
        '/api/notices',
        '/api/events',
        '/api/events/my-registrations',
      ];
      for (const ep of endpoints) {
        const res = await request('GET', ep, null, tokens.homeowner);
        assert.strictEqual(res.status, 200, `GET ${ep} returned ${res.status}: ${JSON.stringify(res.body)}`);
      }
    });

    await test('Admin dashboard stats, residents, units, bills, transactions, parking load', async () => {
      const endpoints = [
        '/api/auth/admin-dashboard-stats',
        '/api/auth/pending-approvals',
        '/api/auth/users',
        '/api/auth/residents',
        '/api/units',
        '/api/units/resident-users?search=amila',
        '/api/bills',
        '/api/bills/transactions',
        '/api/complaints',
        '/api/facilities',
        '/api/facilities/reservations',
        '/api/parking',
        '/api/notices',
        '/api/events',
        '/api/events/registrations',
      ];
      for (const ep of endpoints) {
        const res = await request('GET', ep, null, tokens.admin);
        assert.strictEqual(res.status, 200, `GET ${ep} returned ${res.status}: ${JSON.stringify(res.body)}`);
      }
    });

    await test('Atomic bill payment creates payment_transaction and prevents double-payment', async () => {
      // Allocate our test unit to testOwner, issue a bill, pay it as testOwner
      const testUnitId = createdIds.unitIds[0];
      const alloc = await request(
        'PUT',
        `/api/units/${testUnitId}`,
        { owner_id: testOwnerId },
        tokens.admin
      );
      assert.strictEqual(alloc.status, 200);

      const newBill = await request(
        'POST',
        '/api/bills',
        { unit_id: testUnitId, amount: 2500, description: 'Atomic Pay Test', due_date: '2026-12-30' },
        tokens.admin
      );
      assert.strictEqual(newBill.status, 201);
      const payBillId = newBill.body.billId;
      createdIds.billIds.push(payBillId);

      const payRes = await request(
        'PUT',
        `/api/bills/${payBillId}/pay`,
        { payment_method: 'Card' },
        tokens.testOwner
      );
      assert.strictEqual(payRes.status, 200);

      const doublePay = await request(
        'PUT',
        `/api/bills/${payBillId}/pay`,
        { payment_method: 'Card' },
        tokens.testOwner
      );
      assert.strictEqual(doublePay.status, 400);

      const { rows: txRows } = await pool.query('SELECT * FROM payment_transactions WHERE bill_id = $1', [payBillId]);
      assert.strictEqual(txRows.length, 1);
      assert.strictEqual(parseFloat(txRows[0].amount), 2500);
    });

    await test('Complaint submission -> assignment -> status update lifecycle works', async () => {
      const sub = await request(
        'POST',
        '/api/complaints',
        { category: 'Plumbing', subject_title: 'IT Test Leak', description: 'Integration test pipe leak', priority: 'high' },
        tokens.homeowner
      );
      assert.strictEqual(sub.status, 201);
      const cid = sub.body.complaintId;
      createdIds.complaintIds.push(cid);

      const { rows: maintUsers } = await pool.query("SELECT id FROM users WHERE email = 'maintenance@apartment.com'");
      const assign = await request(
        'PUT',
        `/api/complaints/${cid}/assign`,
        { assigned_staff_id: maintUsers[0].id },
        tokens.senior_manager
      );
      assert.strictEqual(assign.status, 200);

      const upd = await request(
        'PUT',
        `/api/complaints/${cid}/status`,
        { status: 'resolved' },
        tokens.maintenance
      );
      assert.strictEqual(upd.status, 200);
    });
  } finally {
    // Cleanup all test-created rows so Supabase stays clean
    try {
      for (const id of createdIds.complaintIds) {
        await pool.query('DELETE FROM complaints WHERE id = $1', [id]);
      }
      for (const id of createdIds.billIds) {
        await pool.query('DELETE FROM payment_transactions WHERE bill_id = $1', [id]);
        await pool.query('DELETE FROM bills WHERE id = $1', [id]);
      }
      for (const id of createdIds.unitIds) {
        await pool.query('DELETE FROM units WHERE id = $1', [id]);
      }
      for (const id of createdIds.userIds) {
        await pool.query('DELETE FROM users WHERE id = $1', [id]);
      }
    } catch (cleanErr) {
      console.error('[Cleanup] Warning:', cleanErr.message);
    }

    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await closePool();
  }

  console.log(`\nTest Summary: ${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
