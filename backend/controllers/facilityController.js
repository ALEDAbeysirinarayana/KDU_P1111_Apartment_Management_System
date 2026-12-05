const { pool, withTransaction } = require('../config/db');

// @desc    Request a facility reservation
// @route   POST /api/facilities/reserve
// @access  Private (Homeowner / Tenant)
const reserveFacility = async (req, res) => {
  const { facility_name, date, purpose, participants, notes, time_slot } = req.body;
  const userId = req.user.id;

  try {
    if (!facility_name || !date) {
      return res.status(400).json({ message: 'Facility name and date are required.' });
    }

    const { rows: alreadyBooked } = await pool.query(
      "SELECT id FROM facility_reservations WHERE facility_name = $1 AND date = $2 AND status = 'approved'",
      [facility_name, date]
    );

    if (alreadyBooked.length > 0) {
      return res.status(400).json({ message: 'This facility is already reserved and approved for this date.' });
    }

    const { rows } = await pool.query(
      "INSERT INTO facility_reservations (user_id, facility_name, date, purpose, participants, notes, time_slot, status) VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending') RETURNING id",
      [
        userId,
        facility_name,
        date,
        purpose || null,
        participants ? parseInt(participants, 10) : 1,
        notes || null,
        time_slot || null,
      ]
    );

    return res.status(201).json({
      message: 'Facility reservation requested successfully.',
      reservationId: rows[0].id,
    });
  } catch (error) {
    console.error('Reserve facility error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

// @desc    Get facility stats for logged-in user
// @route   GET /api/facilities/stats
// @access  Private
const getFacilityStats = async (req, res) => {
  const { id: userId, role } = req.user;
  try {
    const isAdmin = role === 'admin' || role === 'staff';
    const params = isAdmin ? [] : [userId];
    const userFilter = isAdmin ? '' : 'WHERE r.user_id = $1';

    const { rows: totalsRows } = await pool.query(
      `SELECT
         COUNT(*)::int AS "totalBookings",
         COUNT(*) FILTER (WHERE status = 'pending')::int AS "pendingBookings",
         COUNT(*) FILTER (WHERE status = 'approved')::int AS "approvedBookings",
         COUNT(*) FILTER (WHERE status = 'rejected')::int AS "rejectedBookings"
       FROM facility_reservations r
       ${userFilter}`,
      params
    );

    const totals = totalsRows[0] || {};

    let parkingTotals = { pendingVisitor: 0, approvedVisitor: 0 };
    if (!isAdmin) {
      const { rows: ptRows } = await pool.query(
        `SELECT
           COUNT(*) FILTER (WHERE p.status = 'pending')::int AS "pendingVisitor",
           COUNT(*) FILTER (WHERE p.status = 'approved')::int AS "approvedVisitor"
         FROM parking_management p
         JOIN units u ON p.unit_id = u.id
         WHERE (u.owner_id = $1 OR u.tenant_id = $1) AND p.type = 'guest'`,
        [userId]
      );
      const pt = ptRows[0] || {};
      parkingTotals = {
        pendingVisitor: pt.pendingVisitor || 0,
        approvedVisitor: pt.approvedVisitor || 0,
      };
    }

    return res.status(200).json({
      totalBookings: totals.totalBookings || 0,
      pendingBookings: totals.pendingBookings || 0,
      approvedBookings: totals.approvedBookings || 0,
      rejectedBookings: totals.rejectedBookings || 0,
      pendingVisitorParking: parkingTotals.pendingVisitor,
      approvedVisitorParking: parkingTotals.approvedVisitor,
    });
  } catch (error) {
    console.error('Get facility stats error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

// @desc    Get reservations list based on role
// @route   GET /api/facilities/reservations
// @access  Private (All Roles)
const getReservations = async (req, res) => {
  const { id: userId, role } = req.user;

  try {
    let query = '';
    let params = [];

    if (role === 'admin' || role === 'staff') {
      query = `
        SELECT
          r.*,
          u.email AS resident_email,
          u.full_name AS resident_name,
          u.building_name AS resident_building,
          u.unit_number AS resident_unit
        FROM facility_reservations r
        JOIN users u ON r.user_id = u.id
        ORDER BY r.date DESC
      `;
    } else {
      query = `
        SELECT r.*, u.full_name AS resident_name
        FROM facility_reservations r
        JOIN users u ON r.user_id = u.id
        WHERE r.user_id = $1
        ORDER BY r.date DESC
      `;
      params = [userId];
    }

    const [resRows, facCountRes, activeCountRes, pendingCountRes, parkingCountRes] = await Promise.all([
      pool.query(query, params),
      pool.query('SELECT COUNT(*)::int AS count FROM facilities'),
      pool.query("SELECT COUNT(*)::int AS count FROM facility_reservations WHERE status = 'approved'"),
      pool.query("SELECT COUNT(*)::int AS count FROM facility_reservations WHERE status = 'pending'"),
      pool.query('SELECT COUNT(*)::int AS count FROM parking_management'),
    ]);

    return res.status(200).json({
      reservations: resRows.rows,
      metrics: {
        totalFacilities: facCountRes.rows[0]?.count || 0,
        activeBookings: activeCountRes.rows[0]?.count || 0,
        pendingRequests: pendingCountRes.rows[0]?.count || 0,
        totalParkingSlots: parkingCountRes.rows[0]?.count || 0,
      },
    });
  } catch (error) {
    console.error('Get reservations error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

// @desc    Approve or reject a reservation
// @route   PUT /api/facilities/reservations/:id/approve
// @access  Private (Admin / Staff)
const approveReservation = async (req, res) => {
  const { id } = req.params;
  const { status } = req.body;

  try {
    if (!status || !['approved', 'rejected'].includes(status)) {
      return res.status(400).json({ message: 'Valid status (approved/rejected) is required.' });
    }

    const outcome = await withTransaction(async (client) => {
      const { rows: reservation } = await client.query(
        'SELECT * FROM facility_reservations WHERE id = $1 FOR UPDATE',
        [id]
      );
      if (reservation.length === 0) {
        return { statusCode: 404, message: 'Reservation not found.' };
      }

      const targetReservation = reservation[0];

      if (status === 'approved') {
        const { rows: alreadyBooked } = await client.query(
          "SELECT id FROM facility_reservations WHERE facility_name = $1 AND date = $2 AND status = 'approved' AND id != $3",
          [targetReservation.facility_name, targetReservation.date, id]
        );

        if (alreadyBooked.length > 0) {
          return { statusCode: 400, message: 'Cannot approve. Another request is already approved for this date.' };
        }

        await client.query("UPDATE facility_reservations SET status = 'approved' WHERE id = $1", [id]);
        await client.query(
          "UPDATE facility_reservations SET status = 'rejected' WHERE facility_name = $1 AND date = $2 AND status = 'pending' AND id != $3",
          [targetReservation.facility_name, targetReservation.date, id]
        );
      } else {
        await client.query("UPDATE facility_reservations SET status = 'rejected' WHERE id = $1", [id]);
      }

      return { statusCode: 200, message: `Reservation has been ${status}.` };
    });

    return res.status(outcome.statusCode).json({ message: outcome.message });
  } catch (error) {
    console.error('Approve reservation error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

// @desc    Get all facilities
// @route   GET /api/facilities
// @access  Private (All Roles)
const getFacilities = async (req, res) => {
  try {
    const { rows: facilities } = await pool.query('SELECT * FROM facilities ORDER BY facility_id');
    return res.status(200).json(facilities);
  } catch (error) {
    console.error('Get facilities error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

// @desc    Create new facility
// @route   POST /api/facilities
// @access  Private (Admin / Staff with facility.add)
const createFacility = async (req, res) => {
  const { facility_id, name, description, capacity, status } = req.body;
  try {
    if (!facility_id || !name || !capacity) {
      return res.status(400).json({ message: 'Facility ID, name, and capacity are required.' });
    }
    await pool.query(
      'INSERT INTO facilities (facility_id, name, description, capacity, status) VALUES ($1, $2, $3, $4, $5)',
      [facility_id, name, description || null, parseInt(capacity, 10), status || 'available']
    );
    return res.status(201).json({ message: 'Facility created successfully.' });
  } catch (error) {
    if (error.code === '23505') {
      return res.status(400).json({ message: 'Facility ID already exists.' });
    }
    console.error('Create facility error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

// @desc    Update facility details
// @route   PUT /api/facilities/:id
// @access  Private (Admin / Senior Manager)
const updateFacility = async (req, res) => {
  const { id } = req.params;
  const { facility_id, name, description, capacity, status } = req.body;
  try {
    const { rowCount } = await pool.query(
      'UPDATE facilities SET facility_id = $1, name = $2, description = $3, capacity = $4, status = $5 WHERE id = $6',
      [facility_id, name, description || null, parseInt(capacity, 10), status, id]
    );
    if (rowCount === 0) {
      return res.status(404).json({ message: 'Facility not found.' });
    }
    return res.status(200).json({ message: 'Facility updated successfully.' });
  } catch (error) {
    console.error('Update facility error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

// @desc    Delete a facility
// @route   DELETE /api/facilities/:id
// @access  Private (Admin Only)
const deleteFacility = async (req, res) => {
  const { id } = req.params;
  try {
    const { rowCount } = await pool.query('DELETE FROM facilities WHERE id = $1', [id]);
    if (rowCount === 0) {
      return res.status(404).json({ message: 'Facility not found.' });
    }
    return res.status(200).json({ message: 'Facility deleted successfully.' });
  } catch (error) {
    console.error('Delete facility error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

module.exports = {
  reserveFacility,
  getFacilityStats,
  getReservations,
  approveReservation,
  getFacilities,
  createFacility,
  updateFacility,
  deleteFacility,
};
