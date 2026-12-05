const { pool } = require('../config/db');
const { sendComplaintAssignedEmail, sendComplaintStatusEmail } = require('../utils/emailService');

// @desc    Submit a complaint
// @route   POST /api/complaints
// @access  Private (Homeowner / Tenant)
const submitComplaint = async (req, res) => {
  const { category, subject_title, description, priority, is_emergency } = req.body;
  const userId = req.user.id;

  try {
    if (!category || !description) {
      return res.status(400).json({ message: 'Category and description are required.' });
    }

    const effectivePriority = is_emergency ? 'emergency' : priority || 'medium';

    if (!['low', 'medium', 'high', 'emergency'].includes(effectivePriority)) {
      return res.status(400).json({ message: 'Invalid priority level.' });
    }

    const { rows } = await pool.query(
      'INSERT INTO complaints (user_id, category, subject_title, description, priority, status) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id',
      [
        userId,
        category,
        subject_title || null,
        description,
        effectivePriority,
        effectivePriority === 'emergency' ? 'emergency' : 'pending',
      ]
    );

    return res.status(201).json({
      message: 'Complaint submitted successfully.',
      complaintId: rows[0].id,
    });
  } catch (error) {
    console.error('Submit complaint error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

// @desc    Get per-user complaint stats (for stat cards)
// @route   GET /api/complaints/my-stats
// @access  Private (All Authenticated)
const getMyComplaintStats = async (req, res) => {
  const { id: userId, role } = req.user;

  try {
    const isPrivileged = role === 'admin' || role === 'staff' || role === 'maintenance';
    const params = isPrivileged ? [] : [userId];
    const whereClause = isPrivileged ? '' : 'WHERE user_id = $1';

    const { rows } = await pool.query(
      `SELECT
         COUNT(*)::int AS total,
         COUNT(*) FILTER (WHERE status = 'pending')::int AS pending,
         COUNT(*) FILTER (WHERE status = 'in_progress')::int AS in_progress,
         COUNT(*) FILTER (WHERE status = 'resolved')::int AS resolved,
         COUNT(*) FILTER (WHERE status = 'emergency' OR priority = 'emergency')::int AS emergency,
         COUNT(*) FILTER (
           WHERE EXTRACT(MONTH FROM created_at) = EXTRACT(MONTH FROM CURRENT_DATE)
             AND EXTRACT(YEAR FROM created_at) = EXTRACT(YEAR FROM CURRENT_DATE)
         )::int AS this_month
       FROM complaints
       ${whereClause}`,
      params
    );

    const stats = rows[0] || {};
    return res.status(200).json({
      total: stats.total || 0,
      pending: stats.pending || 0,
      in_progress: stats.in_progress || 0,
      resolved: stats.resolved || 0,
      emergency: stats.emergency || 0,
      this_month: stats.this_month || 0,
    });
  } catch (error) {
    console.error('Get my complaint stats error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

// @desc    Get complaints based on user role and filters
// @route   GET /api/complaints
// @access  Private (All Roles)
const getComplaints = async (req, res) => {
  const { id: userId, role } = req.user;

  try {
    const { status, category, priority, block, search, page = 1, limit = 50 } = req.query;
    const parsedLimit = Math.max(1, Math.min(200, parseInt(limit, 10) || 50));
    const parsedPage = Math.max(1, parseInt(page, 10) || 1);
    const offset = (parsedPage - 1) * parsedLimit;

    const conditions = [];
    const params = [];

    if (role === 'maintenance') {
      params.push(userId);
      conditions.push(`(c.assigned_staff_id = $${params.length} OR c.assigned_staff_id IS NULL)`);
    } else if (role !== 'admin' && role !== 'staff') {
      params.push(userId);
      conditions.push(`c.user_id = $${params.length}`);
    }

    if (status && status !== 'All' && status !== 'Status: All') {
      params.push(status.toLowerCase());
      conditions.push(`c.status = $${params.length}`);
    }

    if (category && category !== 'All' && category !== 'Category: All') {
      params.push(category);
      conditions.push(`c.category = $${params.length}`);
    }

    if (priority && priority !== 'All' && priority !== 'Priority: All') {
      params.push(priority.toLowerCase());
      conditions.push(`c.priority = $${params.length}`);
    }

    if (block && block !== 'All' && block !== 'Block: All') {
      params.push(block);
      conditions.push(`u.building_name = $${params.length}`);
    }

    if (search && search.trim() !== '') {
      params.push(`%${search.trim()}%`);
      const idx = params.length;
      conditions.push(
        `(c.description ILIKE $${idx} OR c.subject_title ILIKE $${idx} OR u.full_name ILIKE $${idx} OR u.email ILIKE $${idx} OR u.unit_number ILIKE $${idx})`
      );
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limitIdx = params.length + 1;
    const offsetIdx = params.length + 2;

    const [countRes, complaintsRes, metricsRes, workloadRes, distRes] = await Promise.all([
      pool.query(
        `SELECT COUNT(*)::int AS count
         FROM complaints c
         JOIN users u ON c.user_id = u.id
         ${whereClause}`,
        params
      ),
      pool.query(
        `SELECT
           c.*,
           u.email AS resident_email,
           u.full_name AS resident_name,
           u.building_name AS resident_building,
           u.unit_number AS resident_unit,
           staff.email AS assigned_staff_email,
           staff.full_name AS assigned_staff_name
         FROM complaints c
         JOIN users u ON c.user_id = u.id
         LEFT JOIN users staff ON c.assigned_staff_id = staff.id
         ${whereClause}
         ORDER BY
           CASE c.priority
             WHEN 'emergency' THEN 1
             WHEN 'high' THEN 2
             WHEN 'medium' THEN 3
             WHEN 'low' THEN 4
           END ASC,
           c.created_at DESC
         LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
        [...params, parsedLimit, offset]
      ),
      pool.query(`
        SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE status = 'pending')::int AS pending,
          COUNT(*) FILTER (WHERE status = 'in_progress')::int AS in_progress,
          COUNT(*) FILTER (WHERE status = 'emergency' OR priority = 'emergency')::int AS emergency
        FROM complaints
      `),
      pool.query(`
        SELECT
          u.id,
          u.full_name AS staff_name,
          u.email AS staff_email,
          u.role,
          COUNT(c.id) FILTER (WHERE c.status IN ('pending', 'in_progress', 'emergency'))::int AS active_tickets
        FROM users u
        LEFT JOIN complaints c ON c.assigned_staff_id = u.id
        WHERE u.role IN ('staff', 'maintenance')
        GROUP BY u.id
        ORDER BY active_tickets DESC
      `),
      pool.query(`
        SELECT
          COUNT(*)::int AS total_active,
          COUNT(*) FILTER (WHERE status = 'pending')::int AS pending_count,
          COUNT(*) FILTER (WHERE status = 'in_progress')::int AS progress_count,
          COUNT(*) FILTER (WHERE status = 'emergency')::int AS emergency_count,
          COUNT(*) FILTER (WHERE status = 'resolved')::int AS resolved_count
        FROM complaints
      `),
    ]);

    const complaintMetrics = metricsRes.rows[0] || {};
    const distribution = distRes.rows[0] || {};

    return res.status(200).json({
      complaints: complaintsRes.rows,
      total: countRes.rows[0]?.count || 0,
      metrics: {
        total: complaintMetrics.total || 0,
        pending: complaintMetrics.pending || 0,
        in_progress: complaintMetrics.in_progress || 0,
        emergency: complaintMetrics.emergency || 0,
      },
      distribution: {
        totalActive: distribution.total_active || 0,
        pendingPercent: distribution.total_active > 0 ? Math.round((distribution.pending_count / distribution.total_active) * 100) : 25,
        progressPercent: distribution.total_active > 0 ? Math.round((distribution.progress_count / distribution.total_active) * 100) : 35,
        emergencyPercent: distribution.total_active > 0 ? Math.round((distribution.emergency_count / distribution.total_active) * 100) : 15,
        resolvedPercent: distribution.total_active > 0 ? Math.round((distribution.resolved_count / distribution.total_active) * 100) : 25,
      },
      staffWorkload: workloadRes.rows,
    });
  } catch (error) {
    console.error('Get complaints error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

// @desc    Update complaint status
// @route   PUT /api/complaints/:id/status
// @access  Private (Admin / Senior Manager / Maintenance)
const updateComplaintStatus = async (req, res) => {
  const { id } = req.params;
  const { status } = req.body;

  try {
    if (!status || !['pending', 'in_progress', 'resolved', 'emergency'].includes(status)) {
      return res.status(400).json({ message: 'Invalid or missing status.' });
    }

    const { rows: existing } = await pool.query(
      `SELECT c.*, u.email AS resident_email, u.full_name AS resident_name,
              staff.full_name AS assigned_staff_name
       FROM complaints c
       JOIN users u ON c.user_id = u.id
       LEFT JOIN users staff ON c.assigned_staff_id = staff.id
       WHERE c.id = $1`,
      [id]
    );
    if (existing.length === 0) {
      return res.status(404).json({ message: 'Complaint not found.' });
    }

    const complaint = existing[0];
    await pool.query('UPDATE complaints SET status = $1 WHERE id = $2', [status, id]);

    if (complaint.resident_email) {
      const ticketId = `Ticket-${1000 + complaint.id}`;
      sendComplaintStatusEmail({
        email: complaint.resident_email,
        residentName: complaint.resident_name,
        ticketId,
        category: complaint.category,
        newStatus: status,
        description: complaint.description,
        assignedStaffName: complaint.assigned_staff_name || null,
      }).catch((err) => console.error('[Email] Complaint status email failed:', err.message));
    }

    return res.status(200).json({ message: 'Complaint status updated successfully.' });
  } catch (error) {
    console.error('Update complaint status error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

// @desc    Assign complaint to a staff/maintenance member
// @route   PUT /api/complaints/:id/assign
// @access  Private (Admin / Senior Manager / Maintenance self-assign)
const assignComplaint = async (req, res) => {
  const { id } = req.params;
  const { assigned_staff_id } = req.body;

  try {
    if (!assigned_staff_id) {
      return res.status(400).json({ message: 'Staff ID is required.' });
    }

    // Maintenance technicians can only self-assign tickets
    if (req.user.role === 'maintenance' && parseInt(assigned_staff_id, 10) !== req.user.id) {
      return res.status(403).json({ message: 'Maintenance staff can only self-assign tickets.' });
    }

    const { rows: existing } = await pool.query(
      `SELECT c.*, u.full_name AS resident_name, u.unit_number AS resident_unit
       FROM complaints c
       JOIN users u ON c.user_id = u.id
       WHERE c.id = $1`,
      [id]
    );
    if (existing.length === 0) {
      return res.status(404).json({ message: 'Complaint not found.' });
    }

    const { rows: staff } = await pool.query('SELECT id, role, full_name, email FROM users WHERE id = $1', [assigned_staff_id]);
    if (staff.length === 0 || !['staff', 'maintenance'].includes(staff[0].role)) {
      return res.status(400).json({ message: 'Assigned user must be a valid staff or maintenance worker.' });
    }

    const complaint = existing[0];
    await pool.query('UPDATE complaints SET assigned_staff_id = $1 WHERE id = $2', [assigned_staff_id, id]);

    if (staff[0].email) {
      const ticketId = `Ticket-${1000 + complaint.id}`;
      sendComplaintAssignedEmail({
        email: staff[0].email,
        staffName: staff[0].full_name,
        ticketId,
        category: complaint.category,
        priority: complaint.priority,
        description: complaint.description,
        residentName: complaint.resident_name,
        residentUnit: complaint.resident_unit,
      }).catch((err) => console.error('[Email] Complaint assignment email failed:', err.message));
    }

    return res.status(200).json({ message: 'Complaint assigned successfully.' });
  } catch (error) {
    console.error('Assign complaint error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

// @desc    Update complaint description (admin/senior manager edit)
// @route   PUT /api/complaints/:id/description
// @access  Private (Admin / Senior Manager)
const updateComplaintDescription = async (req, res) => {
  const { id } = req.params;
  const { description } = req.body;

  try {
    if (!description || description.trim() === '') {
      return res.status(400).json({ message: 'Description is required.' });
    }

    const { rows: existing } = await pool.query('SELECT id FROM complaints WHERE id = $1', [id]);
    if (existing.length === 0) {
      return res.status(404).json({ message: 'Complaint not found.' });
    }

    await pool.query('UPDATE complaints SET description = $1 WHERE id = $2', [description.trim(), id]);
    return res.status(200).json({ message: 'Description updated successfully.' });
  } catch (error) {
    console.error('Update complaint description error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

module.exports = {
  submitComplaint,
  getMyComplaintStats,
  getComplaints,
  updateComplaintStatus,
  assignComplaint,
  updateComplaintDescription,
};
