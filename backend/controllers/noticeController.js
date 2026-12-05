const { pool } = require('../config/db');

// @desc    Get all notices with metrics and distribution
// @route   GET /api/notices
// @access  Private (All Roles)
const getNotices = async (req, res) => {
  try {
    const { search, status, category, priority } = req.query;
    let query = `
      SELECT n.*, u.email AS author_email, u.full_name AS author_name
      FROM notices n
      JOIN users u ON n.created_by = u.id
    `;
    const conditions = [];
    const params = [];

    if (search && search.trim() !== '') {
      params.push(`%${search.trim()}%`);
      const idx = params.length;
      conditions.push(
        `(n.title ILIKE $${idx} OR n.content ILIKE $${idx} OR n.notice_id ILIKE $${idx} OR n.category ILIKE $${idx} OR n.audience ILIKE $${idx})`
      );
    }

    if (status && status !== 'All') {
      params.push(status.toLowerCase());
      conditions.push(`n.status = $${params.length}`);
    }

    if (category && category !== 'All') {
      params.push(category);
      conditions.push(`n.category = $${params.length}`);
    }

    if (priority && priority !== 'All') {
      params.push(priority.toLowerCase());
      conditions.push(`n.priority = $${params.length}`);
    }

    if (conditions.length > 0) {
      query += ' WHERE ' + conditions.join(' AND ');
    }

    query += ' ORDER BY n.created_at DESC';

    const [noticesRes, metricsQueryRes, distQueryRes] = await Promise.all([
      pool.query(query, params),
      pool.query(`
        SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE status = 'published')::int AS active,
          COUNT(*) FILTER (WHERE status = 'scheduled')::int AS scheduled,
          COUNT(*) FILTER (WHERE status IN ('expired', 'archived'))::int AS archived
        FROM notices
      `),
      pool.query(`
        SELECT
          COUNT(*) FILTER (WHERE category IN ('Utility', 'Maintenance', 'Utility & Maintenance'))::int AS utility,
          COUNT(*) FILTER (WHERE category IN ('Event', 'Social', 'Events & Social'))::int AS events,
          COUNT(*) FILTER (WHERE category IN ('Security', 'Security Updates'))::int AS security,
          COUNT(*) FILTER (WHERE category NOT IN ('Utility', 'Maintenance', 'Utility & Maintenance', 'Event', 'Social', 'Events & Social', 'Security', 'Security Updates'))::int AS other
        FROM notices
      `),
    ]);

    const metricsRes = metricsQueryRes.rows[0] || {};
    const distributionRes = distQueryRes.rows[0] || {};

    const totalDist =
      (distributionRes.utility || 0) +
        (distributionRes.events || 0) +
        (distributionRes.security || 0) +
        (distributionRes.other || 0) || 1;

    const distribution = {
      utility: Math.round(((distributionRes.utility || 0) / totalDist) * 100),
      events: Math.round(((distributionRes.events || 0) / totalDist) * 100),
      security: Math.round(((distributionRes.security || 0) / totalDist) * 100),
      other: Math.round(((distributionRes.other || 0) / totalDist) * 100),
    };

    // Build recent notice activity items from latest notices when available
    const recentNotices = noticesRes.rows.slice(0, 3);
    const activities =
      recentNotices.length > 0
        ? recentNotices.map((n) => ({
            id: n.id,
            title: `"${n.title}" (${n.status})`,
            message: `${n.category} notice targeted to ${n.audience || 'All Residents'}.`,
            time: new Date(n.created_at).toLocaleDateString(),
            status: n.status,
            badge: (n.status || 'published').toUpperCase(),
            badge2: n.priority ? n.priority.toUpperCase() : undefined,
          }))
        : [
            {
              id: 1,
              title: '"Water Maintenance" notice published successfully',
              message: 'Sent to residents in Block A & B via Email and App Notification.',
              time: '2 mins ago',
              status: 'published',
              badge: 'PUBLISHED',
              badge2: 'EMAIL SENT',
            },
          ];

    return res.status(200).json({
      notices: noticesRes.rows,
      metrics: {
        totalNotices: metricsRes.total || 0,
        activeNotices: metricsRes.active || 0,
        scheduledNotices: metricsRes.scheduled || 0,
        archivedNotices: metricsRes.archived || 0,
      },
      distribution,
      activities,
    });
  } catch (error) {
    console.error('Get notices error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

// @desc    Publish a new notice
// @route   POST /api/notices
// @access  Private (Admin / Staff)
const createNotice = async (req, res) => {
  const {
    title,
    content,
    category = 'Other',
    expiry_date = null,
    priority = 'low',
    audience = 'All Residents',
    status = 'published',
  } = req.body;
  const userId = req.user.id;

  try {
    if (!title || !content) {
      return res.status(400).json({ message: 'Title and content are required.' });
    }

    const year = new Date().getFullYear();
    const randomNum = Math.floor(100 + Math.random() * 900);
    const noticeIdStr = `NOT-${year}-${randomNum}`;

    await pool.query(
      `INSERT INTO notices (notice_id, title, content, category, created_by, expiry_date, priority, audience, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [noticeIdStr, title, content, category, userId, expiry_date || null, priority, audience, status]
    );

    return res.status(201).json({
      message: 'Notice published successfully.',
      noticeId: noticeIdStr,
    });
  } catch (error) {
    console.error('Create notice error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

// @desc    Update a notice
// @route   PUT /api/notices/:id
// @access  Private (Admin / Staff)
const updateNotice = async (req, res) => {
  const { id } = req.params;
  const { title, content, category, expiry_date, priority, audience, status } = req.body;

  try {
    const { rows: existing } = await pool.query('SELECT id FROM notices WHERE id = $1', [id]);
    if (existing.length === 0) {
      return res.status(404).json({ message: 'Notice not found.' });
    }

    await pool.query(
      `UPDATE notices
       SET title = $1, content = $2, category = $3, expiry_date = $4, priority = $5, audience = $6, status = $7
       WHERE id = $8`,
      [title, content, category, expiry_date || null, priority, audience, status, id]
    );

    return res.status(200).json({ message: 'Notice updated successfully.' });
  } catch (error) {
    console.error('Update notice error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

// @desc    Delete a notice
// @route   DELETE /api/notices/:id
// @access  Private (Admin only)
const deleteNotice = async (req, res) => {
  const { id } = req.params;

  try {
    const { rows: existing } = await pool.query('SELECT id FROM notices WHERE id = $1', [id]);
    if (existing.length === 0) {
      return res.status(404).json({ message: 'Notice not found.' });
    }

    await pool.query('DELETE FROM notices WHERE id = $1', [id]);
    return res.status(200).json({ message: 'Notice deleted successfully.' });
  } catch (error) {
    console.error('Delete notice error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

module.exports = {
  createNotice,
  getNotices,
  updateNotice,
  deleteNotice,
};
