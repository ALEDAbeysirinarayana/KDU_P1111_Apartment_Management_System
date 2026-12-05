const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { pool } = require('../config/db');
const { getJwtSecret, hasStaffPermission, normalizeSubRole } = require('../middleware/authMiddleware');
const { sendRegistrationEmail, sendAdminApprovalEmail, sendOwnerApprovalEmail } = require('../utils/emailService');
require('dotenv').config();

// @desc    Register a new user (Homeowner or Tenant)
// @route   POST /api/auth/register
// @access  Public
const register = async (req, res) => {
  const {
    email,
    password,
    role,
    fullName,
    nicOrPassport,
    phoneNumber,
    buildingName,
    unitNumber,
    vehicleNumber,
    ownerEmail,
    relationshipToOwner,
  } = req.body;

  try {
    // 1. Basic validation
    if (!email || !password || !role || !fullName || !nicOrPassport || !phoneNumber || !buildingName || !unitNumber) {
      return res.status(400).json({ message: 'All required fields must be filled.' });
    }

    const normalizedEmail = String(email).trim().toLowerCase();

    if (password.length < 6) {
      return res.status(400).json({ message: 'Password must be at least 6 characters long.' });
    }

    // 2. Prevent public registration of admin, staff, maintenance roles
    if (!['homeowner', 'tenant'].includes(role)) {
      return res.status(400).json({ message: 'Public registration is only allowed for homeowners and tenants.' });
    }

    // 3. Check if email already exists
    const { rows: existingUsers } = await pool.query('SELECT id FROM users WHERE LOWER(email) = $1', [normalizedEmail]);
    if (existingUsers.length > 0) {
      return res.status(400).json({ message: 'Email is already registered.' });
    }

    // 4. Validate tenant-specific details (must select/provide homeowner email)
    let finalOwnerId = null;
    if (role === 'tenant') {
      if (!ownerEmail) {
        return res.status(400).json({ message: "Tenants must specify the homeowner's email." });
      }
      if (!relationshipToOwner) {
        return res.status(400).json({ message: 'Tenants must specify their relationship to the homeowner.' });
      }

      const { rows: homeowner } = await pool.query(
        'SELECT id, role, status FROM users WHERE LOWER(email) = $1',
        [String(ownerEmail).trim().toLowerCase()]
      );

      if (homeowner.length === 0 || homeowner[0].role !== 'homeowner' || homeowner[0].status !== 'approved') {
        return res.status(400).json({ message: 'No approved homeowner found with the specified email.' });
      }
      finalOwnerId = homeowner[0].id;
    }

    // 5. Hash password
    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(password, salt);

    // 6. Insert user with owner_approved = 0
    const { rows: inserted } = await pool.query(
      `INSERT INTO users (
        email, password_hash, role, status, owner_id, owner_approved,
        full_name, nic_or_passport, phone_number, building_name, unit_number, vehicle_number, relationship_to_owner
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
      RETURNING id`,
      [
        normalizedEmail,
        passwordHash,
        role,
        'pending',
        finalOwnerId,
        0,
        fullName.trim(),
        nicOrPassport.trim(),
        phoneNumber.trim(),
        buildingName.trim(),
        unitNumber.trim(),
        vehicleNumber ? vehicleNumber.trim() : null,
        relationshipToOwner ? relationshipToOwner.trim() : null,
      ]
    );

    // Send registration confirmation email (fire-and-forget)
    sendRegistrationEmail({ email: normalizedEmail, fullName, role }).catch((err) =>
      console.error('[Email] Registration email failed:', err.message)
    );

    return res.status(201).json({
      message: 'Registration successful. Your account is pending approval.',
      userId: inserted[0].id,
    });
  } catch (error) {
    console.error('Registration error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

// @desc    Log in a user
// @route   POST /api/auth/login
// @access  Public
const login = async (req, res) => {
  const { email, password } = req.body;

  try {
    if (!email || !password) {
      return res.status(400).json({ message: 'Email and password are required.' });
    }

    // 1. Fetch user by email (case-insensitive)
    const { rows: users } = await pool.query(
      'SELECT * FROM users WHERE LOWER(email) = $1',
      [String(email).trim().toLowerCase()]
    );
    if (users.length === 0) {
      return res.status(401).json({ message: 'Invalid credentials.' });
    }

    const user = users[0];

    // 2. Verify password
    const isMatch = await bcrypt.compare(password, user.password_hash);
    if (!isMatch) {
      return res.status(401).json({ message: 'Invalid credentials.' });
    }

    // 3. CRITICAL LOGIN LOGIC: check account status (including suspended!)
    if (user.status === 'pending') {
      return res.status(403).json({ message: 'Your registration is pending approval.' });
    }
    if (user.status === 'rejected') {
      return res.status(403).json({ message: 'Your registration has been rejected.' });
    }
    if (user.status === 'suspended') {
      return res.status(403).json({ message: 'Your account has been suspended. Please contact management.' });
    }
    if (user.status !== 'approved') {
      return res.status(403).json({ message: 'Your account is not active.' });
    }

    // 4. Generate JWT Token
    const token = jwt.sign(
      {
        id: user.id,
        email: user.email,
        role: user.role,
        sub_role: user.sub_role || null,
        full_name: user.full_name || null,
      },
      getJwtSecret(),
      { expiresIn: '24h' }
    );

    return res.status(200).json({
      token,
      user: {
        id: user.id,
        email: user.email,
        role: user.role,
        sub_role: user.sub_role || null,
        full_name: user.full_name || null,
      },
    });
  } catch (error) {
    console.error('Login error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

// @desc    Get pending approvals (Admin/Staff or Homeowner)
// @route   GET /api/auth/pending-approvals
// @access  Private (Admin / Staff / Homeowner)
const getPendingApprovals = async (req, res) => {
  const { role, id: userId } = req.user;

  try {
    if (role === 'admin' || role === 'staff') {
      const { rows: pendingHomeowners } = await pool.query(
        `SELECT id, email, role, status, created_at,
                full_name, nic_or_passport, phone_number, building_name, unit_number, vehicle_number
         FROM users
         WHERE role = 'homeowner' AND status = 'pending'
         ORDER BY created_at DESC`
      );

      const { rows: pendingTenants } = await pool.query(
        `SELECT t.id, t.email, t.role, t.status, t.created_at, o.email AS owner_email,
                t.full_name, t.nic_or_passport, t.phone_number, t.building_name, t.unit_number, t.vehicle_number, t.relationship_to_owner
         FROM users t
         JOIN users o ON t.owner_id = o.id
         WHERE t.role = 'tenant' AND t.status = 'pending' AND t.owner_approved = 1
         ORDER BY t.created_at DESC`
      );

      return res.status(200).json({
        homeowners: pendingHomeowners,
        tenants: pendingTenants,
      });
    } else if (role === 'homeowner') {
      const { rows: pendingTenants } = await pool.query(
        `SELECT id, email, role, status, created_at,
                full_name, nic_or_passport, phone_number, building_name, unit_number, vehicle_number, relationship_to_owner
         FROM users
         WHERE role = 'tenant' AND owner_id = $1 AND status = 'pending' AND owner_approved = 0
         ORDER BY created_at DESC`,
        [userId]
      );

      return res.status(200).json({ tenants: pendingTenants });
    } else {
      return res.status(403).json({ message: 'Forbidden.' });
    }
  } catch (error) {
    console.error('Get pending approvals error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

// @desc    Approve or reject a user (Admin/Staff or Homeowner)
// @route   POST /api/auth/approve
// @access  Private (Admin / Staff / Homeowner)
const approveUser = async (req, res) => {
  const { userId, action } = req.body;
  const { role: requesterRole, id: requesterId } = req.user;

  try {
    if (!userId || !action || !['approve', 'reject'].includes(action)) {
      return res.status(400).json({ message: 'User ID and valid action (approve/reject) are required.' });
    }

    const { rows: targetUsers } = await pool.query('SELECT * FROM users WHERE id = $1', [userId]);
    if (targetUsers.length === 0) {
      return res.status(404).json({ message: 'User not found.' });
    }

    const targetUser = targetUsers[0];

    if (requesterRole === 'admin' || requesterRole === 'staff') {
      // Enforce staff sub-role RBAC for approve vs reject
      if (requesterRole === 'staff') {
        const permKey = action === 'approve' ? 'canApprove' : 'canReject';
        if (!hasStaffPermission(req.user, 'users', permKey)) {
          return res.status(403).json({ message: `Forbidden. Your staff role does not have permission to ${action} registrations.` });
        }
      }

      if (targetUser.role === 'homeowner') {
        const finalStatus = action === 'approve' ? 'approved' : 'rejected';
        await pool.query('UPDATE users SET status = $1 WHERE id = $2', [finalStatus, userId]);

        sendAdminApprovalEmail(targetUser, action).catch((err) =>
          console.error('[Email] Admin approval email failed:', err.message)
        );

        return res.status(200).json({ message: `Homeowner has been ${finalStatus}.` });
      }

      if (targetUser.role === 'tenant') {
        if (Number(targetUser.owner_approved) !== 1) {
          return res.status(400).json({ message: 'Tenant must be approved by their homeowner first.' });
        }
        const finalStatus = action === 'approve' ? 'approved' : 'rejected';
        await pool.query('UPDATE users SET status = $1 WHERE id = $2', [finalStatus, userId]);

        sendAdminApprovalEmail(targetUser, action).catch((err) =>
          console.error('[Email] Admin approval email failed:', err.message)
        );

        return res.status(200).json({ message: `Tenant has been ${finalStatus} by Admin.` });
      }

      return res.status(400).json({ message: 'Invalid role for approval.' });
    } else if (requesterRole === 'homeowner') {
      if (targetUser.role !== 'tenant') {
        return res.status(403).json({ message: 'Homeowners can only approve tenants.' });
      }
      if (targetUser.owner_id !== requesterId) {
        return res.status(403).json({ message: 'This tenant is not registered under your unit.' });
      }

      if (action === 'approve') {
        await pool.query('UPDATE users SET owner_approved = 1 WHERE id = $1', [userId]);

        sendOwnerApprovalEmail(targetUser, 'approve').catch((err) =>
          console.error('[Email] Homeowner approval email failed:', err.message)
        );

        return res.status(200).json({ message: 'Tenant approved by Homeowner. Now pending Admin approval.' });
      } else {
        await pool.query("UPDATE users SET status = 'rejected' WHERE id = $1", [userId]);

        sendOwnerApprovalEmail(targetUser, 'reject').catch((err) =>
          console.error('[Email] Homeowner rejection email failed:', err.message)
        );

        return res.status(200).json({ message: 'Tenant request rejected by Homeowner.' });
      }
    } else {
      return res.status(403).json({ message: 'Forbidden. You do not have permission to perform this action.' });
    }
  } catch (error) {
    console.error('Approve user error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

// @desc    Get all active homeowners (useful for Tenant registration dropdown)
// @route   GET /api/auth/homeowners
// @access  Public
const getApprovedHomeowners = async (req, res) => {
  try {
    const { rows: homeowners } = await pool.query(
      "SELECT id, email FROM users WHERE role = 'homeowner' AND status = 'approved' ORDER BY email ASC"
    );
    return res.status(200).json(homeowners);
  } catch (error) {
    console.error('Get homeowners error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

// @desc    Get available units grouped by building for public registration dropdown
// @route   GET /api/auth/available-units
// @access  Public
const getPublicAvailableUnits = async (req, res) => {
  try {
    const { rows: units } = await pool.query(
      `SELECT id, block_name, floor_number, unit_number, type, status
       FROM units
       ORDER BY block_name ASC, floor_number ASC, unit_number ASC`
    );

    const blocks = Array.from(new Set(units.map((u) => u.block_name))).filter(Boolean);

    return res.status(200).json({
      blocks: blocks.length > 0 ? blocks : ['Block A', 'Block B', 'Block C', 'Block D'],
      units,
    });
  } catch (error) {
    console.error('Get available units error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

// @desc    Get admin dashboard stats and metrics
// @route   GET /api/auth/admin-dashboard-stats
// @access  Private (Admin / Staff)
const getAdminDashboardStats = async (req, res) => {
  if (!['admin', 'staff'].includes(req.user.role)) {
    return res.status(403).json({ message: 'Access denied.' });
  }

  try {
    const [
      totalUnitsRes,
      occupiedUnitsRes,
      totalResidentsRes,
      pendingApprovalsRes,
      activeComplaintsRes,
      emergencyComplaintsRes,
      pendingBookingsRes,
      overduePaymentsRes,
      complaintSegRes,
      bookingSegRes,
      poolBookingsRes,
      clubBookingsRes,
      loungeBookingsRes,
      recentComplaintsRes,
      recentRegistrationsRes,
      recentBillsRes,
      recentNoticesRes,
    ] = await Promise.all([
      pool.query('SELECT COUNT(*)::int AS count FROM units'),
      pool.query('SELECT COUNT(*)::int AS count FROM units WHERE owner_id IS NOT NULL OR tenant_id IS NOT NULL'),
      pool.query("SELECT COUNT(*)::int AS count FROM users WHERE role IN ('homeowner', 'tenant') AND status = 'approved'"),
      pool.query("SELECT COUNT(*)::int AS count FROM users WHERE role IN ('homeowner', 'tenant') AND status = 'pending'"),
      pool.query("SELECT COUNT(*)::int AS count FROM complaints WHERE status IN ('pending', 'in_progress')"),
      pool.query("SELECT COUNT(*)::int AS count FROM complaints WHERE priority = 'high' AND status IN ('pending', 'in_progress')"),
      pool.query("SELECT COUNT(*)::int AS count FROM facility_reservations WHERE status = 'pending'"),
      pool.query("SELECT COUNT(*)::int AS count FROM bills WHERE status = 'unpaid' AND due_date < CURRENT_DATE"),
      pool.query(`
        SELECT
          COUNT(*) FILTER (WHERE priority = 'high' AND status IN ('pending', 'in_progress'))::int AS emergency,
          COUNT(*) FILTER (WHERE status = 'pending' AND priority != 'high')::int AS pending,
          COUNT(*) FILTER (WHERE status = 'in_progress' AND priority != 'high')::int AS in_progress,
          COUNT(*) FILTER (WHERE status = 'resolved')::int AS completed
        FROM complaints
      `),
      pool.query(`
        SELECT
          COUNT(*) FILTER (WHERE status = 'approved')::int AS approved,
          COUNT(*) FILTER (WHERE status = 'pending')::int AS pending,
          COUNT(*) FILTER (WHERE status = 'rejected')::int AS rejected
        FROM facility_reservations
      `),
      pool.query("SELECT COUNT(*)::int AS count FROM facility_reservations WHERE facility_name = 'Swimming Pool Annex' AND status = 'approved'"),
      pool.query("SELECT COUNT(*)::int AS count FROM facility_reservations WHERE facility_name = 'Clubhouse Hall' AND status = 'approved'"),
      pool.query("SELECT COUNT(*)::int AS count FROM facility_reservations WHERE facility_name = 'Rooftop Lounge' AND status = 'approved'"),
      pool.query(`
        SELECT c.id, c.category, c.status, c.created_at, u.full_name, u.building_name, u.unit_number
        FROM complaints c
        JOIN users u ON c.user_id = u.id
        ORDER BY c.created_at DESC LIMIT 3
      `),
      pool.query(`
        SELECT id, email, role, created_at, status, full_name, building_name, unit_number
        FROM users
        WHERE role IN ('homeowner', 'tenant')
        ORDER BY created_at DESC LIMIT 3
      `),
      pool.query(`
        SELECT b.id, b.amount, b.description, b.status, b.created_at, u.block_name, u.unit_number
        FROM bills b
        JOIN units u ON b.unit_id = u.id
        ORDER BY b.created_at DESC LIMIT 3
      `),
      pool.query(`
        SELECT n.id, n.title, n.created_at, u.email AS author_email
        FROM notices n
        JOIN users u ON n.created_by = u.id
        ORDER BY n.created_at DESC LIMIT 3
      `),
    ]);

    const seg = complaintSegRes.rows[0] || {};
    const bSeg = bookingSegRes.rows[0] || {};

    const facilityUsage = {
      swimmingPool: Math.min(95, 45 + (poolBookingsRes.rows[0]?.count || 0) * 8),
      gymnasium: Math.min(95, 62 + (loungeBookingsRes.rows[0]?.count || 0) * 3),
      clubhouse: Math.min(95, 30 + (clubBookingsRes.rows[0]?.count || 0) * 10),
    };

    const activities = [];

    recentComplaintsRes.rows.forEach((c) => {
      activities.push({
        id: `complaint_${c.id}`,
        title: `Complaint #${c.id}`,
        message: `${c.category} reported in Unit ${c.building_name || 'Block'}-${c.unit_number || '?'}`,
        badge: c.status === 'pending' ? 'NEW' : c.status.toUpperCase(),
        badgeType: c.status === 'pending' ? 'urgent' : c.status === 'in_progress' ? 'info' : 'success',
        created_at: c.created_at,
      });
    });

    recentRegistrationsRes.rows.forEach((r) => {
      activities.push({
        id: `reg_${r.id}`,
        title: 'New Resident',
        message: `${r.full_name || r.email} applied for Unit ${r.building_name || 'Block'}-${r.unit_number || '?'}`,
        badge: r.status === 'pending' ? 'APPROVAL' : 'SUCCESS',
        badgeType: r.status === 'pending' ? 'info' : 'success',
        created_at: r.created_at,
      });
    });

    recentBillsRes.rows.forEach((b) => {
      activities.push({
        id: `bill_${b.id}`,
        title: b.status === 'paid' ? 'Invoice Paid' : 'Invoice Generated',
        message: `${b.description} ${b.status === 'paid' ? 'paid' : 'issued'} for Unit ${b.block_name}-${b.unit_number}`,
        badge: b.status === 'paid' ? 'SUCCESS' : 'PENDING',
        badgeType: b.status === 'paid' ? 'success' : 'info',
        created_at: b.created_at,
      });
    });

    recentNoticesRes.rows.forEach((n) => {
      activities.push({
        id: `notice_${n.id}`,
        title: 'Notice Board',
        message: `${n.title} published by Admin`,
        badge: 'SYSTEM',
        badgeType: 'system',
        created_at: n.created_at,
      });
    });

    activities.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));

    return res.status(200).json({
      metrics: {
        totalUnits: totalUnitsRes.rows[0]?.count || 0,
        occupiedUnits: occupiedUnitsRes.rows[0]?.count || 0,
        totalResidents: totalResidentsRes.rows[0]?.count || 0,
        pendingUserApprovals: pendingApprovalsRes.rows[0]?.count || 0,
        activeComplaints: activeComplaintsRes.rows[0]?.count || 0,
        emergencyComplaints: emergencyComplaintsRes.rows[0]?.count || 0,
        pendingFacilityBookings: pendingBookingsRes.rows[0]?.count || 0,
        overduePayments: overduePaymentsRes.rows[0]?.count || 0,
      },
      complaintStatus: {
        emergency: seg.emergency || 0,
        pending: seg.pending || 0,
        inProgress: seg.in_progress || 0,
        completed: seg.completed || 0,
      },
      bookingStatus: {
        approved: bSeg.approved || 0,
        pending: bSeg.pending || 0,
        rejected: bSeg.rejected || 0,
      },
      facilityUsage,
      activities: activities.slice(0, 5),
    });
  } catch (error) {
    console.error('Get admin dashboard stats error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

// @desc    Get residents with filters, pagination, and payment clearances
// @route   GET /api/auth/residents
// @access  Private (Admin / Staff)
const getApprovedResidents = async (req, res) => {
  const { role: requesterRole } = req.user;
  if (requesterRole !== 'admin' && requesterRole !== 'staff') {
    return res.status(403).json({ message: 'Access denied.' });
  }

  try {
    const { status, block, search, page = 1, limit = 10 } = req.query;
    const parsedLimit = Math.max(1, Math.min(100, parseInt(limit, 10) || 10));
    const parsedPage = Math.max(1, parseInt(page, 10) || 1);
    const offset = (parsedPage - 1) * parsedLimit;

    const conditions = ["u.role IN ('homeowner', 'tenant')"];
    const params = [];

    if (status && status !== 'All' && status !== '') {
      params.push(status.toLowerCase());
      conditions.push(`u.status = $${params.length}`);
    }

    if (block && block !== 'All' && block !== '') {
      params.push(block);
      conditions.push(`u.building_name = $${params.length}`);
    }

    if (search && search.trim() !== '') {
      params.push(`%${search.trim()}%`);
      const idx = params.length;
      conditions.push(`(u.full_name ILIKE $${idx} OR u.email ILIKE $${idx} OR u.phone_number ILIKE $${idx})`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const countQuery = `SELECT COUNT(*)::int AS count FROM users u ${whereClause}`;
    const { rows: countRes } = await pool.query(countQuery, params);
    const totalMatch = countRes[0]?.count || 0;

    const limitIdx = params.length + 1;
    const offsetIdx = params.length + 2;
    const selectQuery = `
      SELECT
        u.id, u.email, u.role, u.status, u.created_at,
        u.full_name, u.nic_or_passport, u.phone_number, u.building_name, u.unit_number, u.vehicle_number,
        COALESCE(
          (SELECT SUM(b.amount)
           FROM bills b
           JOIN units un ON b.unit_id = un.id
           WHERE (un.owner_id = u.id OR un.tenant_id = u.id) AND b.status = 'unpaid'),
          0
        )::float AS outstanding_amount
      FROM users u
      ${whereClause}
      ORDER BY u.created_at DESC
      LIMIT $${limitIdx} OFFSET $${offsetIdx}
    `;
    const { rows: residents } = await pool.query(selectQuery, [...params, parsedLimit, offset]);

    const { rows: metricsRes } = await pool.query(`
      SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE status = 'approved')::int AS active,
        COUNT(*) FILTER (WHERE status = 'rejected')::int AS vacated,
        COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '30 days')::int AS new_residents
      FROM users
      WHERE role IN ('homeowner', 'tenant')
    `);

    const summaryMetrics = {
      total: metricsRes[0]?.total || 0,
      active: metricsRes[0]?.active || 0,
      vacated: metricsRes[0]?.vacated || 0,
      new_residents: metricsRes[0]?.new_residents || 0,
    };

    return res.status(200).json({
      residents,
      total: totalMatch,
      metrics: summaryMetrics,
    });
  } catch (error) {
    console.error('Get residents error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

// @desc    Get resident dashboard stats and metrics
// @route   GET /api/auth/resident-dashboard-stats
// @access  Private (Homeowner / Tenant)
const getResidentDashboardStats = async (req, res) => {
  const userId = req.user.id;

  try {
    const [
      pendingComplaintsRes,
      urgentComplaintsRes,
      upcomingBookingsRes,
      nextBookingRes,
      pendingPaymentsRes,
      nextPaymentDueRes,
      activeNoticesRes,
      latestNoticesRes,
      myComplaintsRes,
      myBillsRes,
      userComplaintsRes,
      userBookingsRes,
      userPaymentsRes,
    ] = await Promise.all([
      pool.query("SELECT COUNT(*)::int AS count FROM complaints WHERE user_id = $1 AND status IN ('pending', 'in_progress')", [userId]),
      pool.query("SELECT COUNT(*)::int AS count FROM complaints WHERE user_id = $1 AND priority = 'high' AND status IN ('pending', 'in_progress')", [userId]),
      pool.query("SELECT COUNT(*)::int AS count FROM facility_reservations WHERE user_id = $1 AND status = 'approved' AND date >= CURRENT_DATE", [userId]),
      pool.query("SELECT facility_name, date FROM facility_reservations WHERE user_id = $1 AND status = 'approved' AND date >= CURRENT_DATE ORDER BY date ASC LIMIT 1", [userId]),
      pool.query(
        `SELECT COALESCE(SUM(b.amount), 0)::float AS total FROM bills b
         JOIN units u ON b.unit_id = u.id
         WHERE (u.owner_id = $1 OR u.tenant_id = $1) AND b.status = 'unpaid'`,
        [userId]
      ),
      pool.query(
        `SELECT b.due_date FROM bills b
         JOIN units u ON b.unit_id = u.id
         WHERE (u.owner_id = $1 OR u.tenant_id = $1) AND b.status = 'unpaid'
         ORDER BY b.due_date ASC LIMIT 1`,
        [userId]
      ),
      pool.query('SELECT COUNT(*)::int AS count FROM notices'),
      pool.query(
        `SELECT n.*, u.email AS author_email FROM notices n
         JOIN users u ON n.created_by = u.id
         ORDER BY n.created_at DESC LIMIT 3`
      ),
      pool.query('SELECT * FROM complaints WHERE user_id = $1 ORDER BY created_at DESC LIMIT 3', [userId]),
      pool.query(
        `SELECT b.*, u.block_name, u.unit_number FROM bills b
         JOIN units u ON b.unit_id = u.id
         WHERE (u.owner_id = $1 OR u.tenant_id = $1)
         ORDER BY b.due_date DESC LIMIT 5`,
        [userId]
      ),
      pool.query('SELECT id, category, created_at, status FROM complaints WHERE user_id = $1 ORDER BY created_at DESC LIMIT 3', [userId]),
      pool.query('SELECT id, facility_name, date, status, created_at FROM facility_reservations WHERE user_id = $1 ORDER BY created_at DESC LIMIT 3', [userId]),
      pool.query(
        `SELECT b.id, b.amount, b.description, b.status, b.created_at FROM bills b
         JOIN units u ON b.unit_id = u.id
         WHERE (u.owner_id = $1 OR u.tenant_id = $1)
         ORDER BY b.created_at DESC LIMIT 3`,
        [userId]
      ),
    ]);

    const activities = [];

    userComplaintsRes.rows.forEach((c) => {
      activities.push({
        id: `complaint_${c.id}`,
        title: 'Complaint submitted',
        message: `${c.category} request submitted (Status: ${c.status})`,
        created_at: c.created_at,
        type: 'complaint',
      });
    });

    userBookingsRes.rows.forEach((b) => {
      activities.push({
        id: `booking_${b.id}`,
        title: b.status === 'approved' ? 'Booking confirmed' : 'Booking requested',
        message: `${b.facility_name} reserved for ${new Date(b.date).toLocaleDateString()} (${b.status})`,
        created_at: b.created_at,
        type: 'booking',
      });
    });

    userPaymentsRes.rows.forEach((p) => {
      activities.push({
        id: `payment_${p.id}`,
        title: p.status === 'paid' ? 'Invoice paid' : 'Invoice generated',
        message: `${p.description} - $${p.amount} (${p.status})`,
        created_at: p.created_at,
        type: 'payment',
      });
    });

    activities.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));

    return res.status(200).json({
      metrics: {
        pendingComplaints: pendingComplaintsRes.rows[0]?.count || 0,
        urgentComplaints: urgentComplaintsRes.rows[0]?.count || 0,
        upcomingBookings: upcomingBookingsRes.rows[0]?.count || 0,
        pendingPayments: pendingPaymentsRes.rows[0]?.total || 0,
        activeNotices: activeNoticesRes.rows[0]?.count || 0,
        nextBooking: nextBookingRes.rows[0] || null,
        nextPaymentDue: nextPaymentDueRes.rows[0]?.due_date || null,
      },
      latestNotices: latestNoticesRes.rows,
      myComplaints: myComplaintsRes.rows,
      myBills: myBillsRes.rows,
      activities: activities.slice(0, 5),
    });
  } catch (error) {
    console.error('Get resident dashboard stats error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

// @desc    Update own profile details
// @route   PUT /api/auth/profile
// @access  Private (All Roles)
const updateProfile = async (req, res) => {
  const { full_name, phone_number, vehicle_number } = req.body;
  const userId = req.user.id;

  try {
    await pool.query(
      'UPDATE users SET full_name = $1, phone_number = $2, vehicle_number = $3 WHERE id = $4',
      [full_name || null, phone_number || null, vehicle_number || null, userId]
    );

    return res.status(200).json({ message: 'Profile updated successfully.' });
  } catch (error) {
    console.error('Update profile error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

// @desc    Get all users (filtered and paginated)
// @route   GET /api/auth/users
// @access  Private (Admin / Staff)
const getAllUsers = async (req, res) => {
  const { role: requesterRole } = req.user;
  if (requesterRole !== 'admin' && requesterRole !== 'staff') {
    return res.status(403).json({ message: 'Access denied.' });
  }

  try {
    const { role, status, search, page = 1, limit = 10 } = req.query;
    const parsedLimit = Math.max(1, Math.min(100, parseInt(limit, 10) || 10));
    const parsedPage = Math.max(1, parseInt(page, 10) || 1);
    const offset = (parsedPage - 1) * parsedLimit;

    const conditions = [];
    const params = [];

    if (role && role !== 'All' && role !== '') {
      params.push(role.toLowerCase());
      conditions.push(`role = $${params.length}`);
    }

    if (status && status !== 'All' && status !== '') {
      let mappedStatus = status.toLowerCase();
      if (mappedStatus === 'active') mappedStatus = 'approved';
      params.push(mappedStatus);
      conditions.push(`status = $${params.length}`);
    }

    if (search && search.trim() !== '') {
      params.push(`%${search.trim()}%`);
      const idx = params.length;
      conditions.push(`(full_name ILIKE $${idx} OR email ILIKE $${idx} OR unit_number ILIKE $${idx})`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const { rows: countRes } = await pool.query(`SELECT COUNT(*)::int AS count FROM users ${whereClause}`, params);
    const totalMatch = countRes[0]?.count || 0;

    const limitIdx = params.length + 1;
    const offsetIdx = params.length + 2;
    const { rows: users } = await pool.query(
      `SELECT id, email, role, sub_role, status, created_at, full_name, nic_or_passport, phone_number, building_name, unit_number, vehicle_number
       FROM users
       ${whereClause}
       ORDER BY created_at DESC
       LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
      [...params, parsedLimit, offset]
    );

    const { rows: metricsRes } = await pool.query(`
      SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE status = 'approved')::int AS active,
        COUNT(*) FILTER (WHERE status = 'pending')::int AS pending,
        COUNT(*) FILTER (WHERE status = 'suspended')::int AS suspended
      FROM users
    `);

    const systemMetrics = {
      total: metricsRes[0]?.total || 0,
      active: metricsRes[0]?.active || 0,
      pending: metricsRes[0]?.pending || 0,
      suspended: metricsRes[0]?.suspended || 0,
    };

    return res.status(200).json({
      users,
      total: totalMatch,
      metrics: systemMetrics,
    });
  } catch (error) {
    console.error('Get all users error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

// @desc    Admin or permitted Staff create user
// @route   POST /api/auth/users
// @access  Private (Admin / Staff with users.add)
const adminCreateUser = async (req, res) => {
  const { role: requesterRole } = req.user;
  if (requesterRole !== 'admin' && !hasStaffPermission(req.user, 'users', 'add')) {
    return res.status(403).json({ message: 'Access denied.' });
  }

  const { email, password, role, status, full_name, phone_number, building_name, unit_number, vehicle_number, sub_role } = req.body;

  try {
    if (!email || !password || !role) {
      return res.status(400).json({ message: 'Email, password, and role are required.' });
    }

    if (!['admin', 'staff', 'maintenance', 'homeowner', 'tenant'].includes(role)) {
      return res.status(400).json({ message: 'Invalid role specified.' });
    }

    // Staff cannot create Admin accounts
    if (requesterRole !== 'admin' && role === 'admin') {
      return res.status(403).json({ message: 'Forbidden. Staff members cannot create Administrator accounts.' });
    }

    if (password.length < 6) {
      return res.status(400).json({ message: 'Password must be at least 6 characters long.' });
    }

    const normalizedEmail = String(email).trim().toLowerCase();
    const { rows: existing } = await pool.query('SELECT id FROM users WHERE LOWER(email) = $1', [normalizedEmail]);
    if (existing.length > 0) {
      return res.status(400).json({ message: 'User with this email already exists.' });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const userStatus = ['pending', 'approved', 'rejected', 'suspended'].includes(status) ? status : 'approved';
    const finalSubRole = role === 'staff' ? normalizeSubRole(sub_role) : null;

    await pool.query(
      `INSERT INTO users (email, password_hash, role, sub_role, status, full_name, phone_number, building_name, unit_number, vehicle_number)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        normalizedEmail,
        passwordHash,
        role,
        finalSubRole,
        userStatus,
        full_name || null,
        phone_number || null,
        building_name || null,
        unit_number || null,
        vehicle_number || null,
      ]
    );

    return res.status(201).json({ message: 'User created successfully.' });
  } catch (error) {
    console.error('Admin create user error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

// @desc    Update user status (Approve, Suspend, etc.)
// @route   PUT /api/auth/users/:id/status
// @access  Private (Admin / Senior Manager)
const updateUserStatus = async (req, res) => {
  const { role: requesterRole } = req.user;
  if (requesterRole !== 'admin' && !hasStaffPermission(req.user, 'users', 'edit')) {
    return res.status(403).json({ message: 'Access denied.' });
  }

  const { id } = req.params;
  const { status } = req.body;

  try {
    if (!status || !['pending', 'approved', 'rejected', 'suspended'].includes(status)) {
      return res.status(400).json({ message: 'Valid status is required.' });
    }

    const { rows: target } = await pool.query('SELECT id, role FROM users WHERE id = $1', [id]);
    if (target.length === 0) {
      return res.status(404).json({ message: 'User not found.' });
    }

    if (requesterRole !== 'admin' && target[0].role === 'admin') {
      return res.status(403).json({ message: 'Forbidden. Staff cannot change an Administrator status.' });
    }

    await pool.query('UPDATE users SET status = $1 WHERE id = $2', [status, id]);
    return res.status(200).json({ message: `User status updated to ${status}.` });
  } catch (error) {
    console.error('Update user status error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

// @desc    Delete user account
// @route   DELETE /api/auth/users/:id
// @access  Private (Admin only)
const deleteUser = async (req, res) => {
  const { role: requesterRole } = req.user;
  if (requesterRole !== 'admin') {
    return res.status(403).json({ message: 'Access denied. Admin only.' });
  }

  const { id } = req.params;

  try {
    if (parseInt(id, 10) === req.user.id) {
      return res.status(400).json({ message: 'Cannot delete your own administrator account.' });
    }

    const { rows: target } = await pool.query('SELECT id FROM users WHERE id = $1', [id]);
    if (target.length === 0) {
      return res.status(404).json({ message: 'User not found.' });
    }

    await pool.query('DELETE FROM users WHERE id = $1', [id]);
    return res.status(200).json({ message: 'User deleted successfully.' });
  } catch (error) {
    console.error('Delete user error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

// @desc    Admin / Senior Manager edit/update user details
// @route   PUT /api/auth/users/:id
// @access  Private (Admin / Senior Manager)
const adminUpdateUser = async (req, res) => {
  const { role: requesterRole } = req.user;
  if (requesterRole !== 'admin' && !hasStaffPermission(req.user, 'users', 'edit')) {
    return res.status(403).json({ message: 'Access denied.' });
  }

  const { id } = req.params;
  const {
    full_name,
    email,
    role,
    status,
    building_name,
    unit_number,
    phone_number,
    vehicle_number,
    nic_or_passport,
    sub_role,
  } = req.body;

  try {
    const { rows: target } = await pool.query('SELECT id, role FROM users WHERE id = $1', [id]);
    if (target.length === 0) {
      return res.status(404).json({ message: 'User not found.' });
    }

    if (requesterRole !== 'admin' && (target[0].role === 'admin' || role === 'admin')) {
      return res.status(403).json({ message: 'Forbidden. Staff cannot modify or promote Administrator accounts.' });
    }

    let normalizedEmail = null;
    if (email) {
      normalizedEmail = String(email).trim().toLowerCase();
      const { rows: existing } = await pool.query(
        'SELECT id FROM users WHERE LOWER(email) = $1 AND id != $2',
        [normalizedEmail, id]
      );
      if (existing.length > 0) {
        return res.status(400).json({ message: 'Email address is already in use.' });
      }
    }

    const effectiveRole = role || target[0].role;
    const finalSubRole = effectiveRole === 'staff' ? normalizeSubRole(sub_role) : null;

    await pool.query(
      `UPDATE users SET
        full_name = $1,
        email = COALESCE($2, email),
        role = COALESCE($3, role),
        sub_role = $4,
        status = COALESCE($5, status),
        building_name = $6,
        unit_number = $7,
        phone_number = $8,
        vehicle_number = $9,
        nic_or_passport = $10
       WHERE id = $11`,
      [
        full_name !== undefined ? full_name : null,
        normalizedEmail,
        role || null,
        finalSubRole,
        status || null,
        building_name !== undefined ? building_name : null,
        unit_number !== undefined ? unit_number : null,
        phone_number !== undefined ? phone_number : null,
        vehicle_number !== undefined ? vehicle_number : null,
        nic_or_passport !== undefined ? nic_or_passport : null,
        id,
      ]
    );

    return res.status(200).json({ message: 'User details updated successfully.' });
  } catch (error) {
    console.error('Admin update user error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

// @desc    Retrieve list of seed accounts with test credentials (DEV ONLY)
// @route   GET /api/auth/credentials
// @access  Disabled in production unless ENABLE_DEMO_CREDENTIALS=true
const getTestCredentials = async (req, res) => {
  const isProd = process.env.NODE_ENV === 'production';
  const allowDemo = process.env.ENABLE_DEMO_CREDENTIALS === 'true';

  if (isProd && !allowDemo) {
    return res.status(403).json({
      success: false,
      message: 'Demo credentials endpoint is disabled in production.',
    });
  }

  try {
    const { rows: users } = await pool.query(
      `SELECT id, email, role, sub_role, status, full_name, building_name, unit_number, phone_number, nic_or_passport, vehicle_number, relationship_to_owner
       FROM users
       ORDER BY CASE role
         WHEN 'admin' THEN 1
         WHEN 'staff' THEN 2
         WHEN 'maintenance' THEN 3
         WHEN 'homeowner' THEN 4
         WHEN 'tenant' THEN 5
         ELSE 6
       END, email ASC`
    );

    const defaultPasswords = {
      'admin@apartment.com': 'AdminPass123!',
      'staff@apartment.com': 'StaffPass123!',
      'maintenance@apartment.com': 'MaintenancePass123!',
      'homeowner@apartment.com': 'OwnerPass123!',
    };

    const formattedUsers = users.map((u) => {
      let pass = defaultPasswords[u.email];
      if (!pass) {
        if (u.role === 'admin') pass = 'AdminPass123!';
        else if (u.role === 'staff') pass = 'StaffPass123!';
        else if (u.role === 'maintenance') pass = 'MaintenancePass123!';
        else if (u.role === 'homeowner') pass = 'OwnerPass123!';
        else if (u.role === 'tenant') pass = 'TenantPass123!';
        else pass = 'Pass123!';
      }
      return {
        ...u,
        default_password: pass,
      };
    });

    return res.status(200).json({
      success: true,
      count: formattedUsers.length,
      credentials: formattedUsers,
    });
  } catch (error) {
    console.error('Get test credentials error:', error);
    return res.status(500).json({ message: 'Failed to retrieve test credentials.' });
  }
};

module.exports = {
  register,
  login,
  getPendingApprovals,
  approveUser,
  getApprovedHomeowners,
  getAdminDashboardStats,
  getApprovedResidents,
  getResidentDashboardStats,
  updateProfile,
  getAllUsers,
  adminCreateUser,
  updateUserStatus,
  deleteUser,
  adminUpdateUser,
  getPublicAvailableUnits,
  getTestCredentials,
};
