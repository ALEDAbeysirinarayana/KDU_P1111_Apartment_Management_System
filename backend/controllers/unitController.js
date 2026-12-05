const { pool, withTransaction } = require('../config/db');

// @desc    Get all units with owner, tenant, and parking details
// @route   GET /api/units
// @access  Private (Admin / Staff)
const getUnits = async (req, res) => {
  try {
    const { block, floor, status, type, search } = req.query;

    const conditions = [];
    const params = [];

    if (block && block !== 'All' && block !== 'All Blocks') {
      params.push(block);
      conditions.push(`u.block_name = $${params.length}`);
    }

    if (floor && floor !== 'All' && floor !== 'All Floors') {
      const parsedFloor = parseInt(floor, 10);
      if (!Number.isNaN(parsedFloor)) {
        params.push(parsedFloor);
        conditions.push(`u.floor_number = $${params.length}`);
      }
    }

    if (status && status !== 'All' && status !== 'Status') {
      params.push(status.toLowerCase());
      conditions.push(`u.status = $${params.length}`);
    }

    if (type && type !== 'All' && type !== 'Unit Type') {
      params.push(type);
      conditions.push(`u.type = $${params.length}`);
    }

    if (search && search.trim() !== '') {
      params.push(`%${search.trim()}%`);
      const idx = params.length;
      conditions.push(
        `(u.unit_number ILIKE $${idx} OR u.block_name ILIKE $${idx} OR owner.full_name ILIKE $${idx} OR owner.email ILIKE $${idx} OR tenant.full_name ILIKE $${idx} OR tenant.email ILIKE $${idx} OR u_user.full_name ILIKE $${idx} OR u_user.email ILIKE $${idx})`
      );
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const [unitsRes, unitMetricsRes, parkingMetricsRes] = await Promise.all([
      pool.query(
        `SELECT
           u.id, u.block_name, u.floor_number, u.unit_number, u.type, u.status,
           u.owner_id,
           owner.email AS owner_email,
           COALESCE(owner.full_name, owner.email) AS owner_name,
           u.tenant_id,
           tenant.email AS tenant_email,
           COALESCE(tenant.full_name, tenant.email) AS tenant_name,
           u.parking_slot_id, p.slot_number AS parking_slot_number,
           COALESCE(tenant.full_name, tenant.email, owner.full_name, owner.email, MAX(u_user.full_name), MAX(u_user.email), 'Resident') AS resident_name,
           COALESCE(tenant.email, owner.email, MAX(u_user.email), NULL) AS resident_email,
           CASE
             WHEN tenant.id IS NOT NULL THEN 'Tenant'
             WHEN owner.id IS NOT NULL THEN 'Homeowner'
             WHEN MAX(u_user.id) IS NOT NULL THEN INITCAP(MAX(u_user.role))
             ELSE 'Vacant'
           END AS resident_role
         FROM units u
         LEFT JOIN users owner ON u.owner_id = owner.id
         LEFT JOIN users tenant ON u.tenant_id = tenant.id
         LEFT JOIN users u_user ON (u_user.unit_number = u.unit_number AND u_user.status = 'approved')
         LEFT JOIN parking_management p ON u.parking_slot_id = p.id
         ${whereClause}
         GROUP BY u.id, u.block_name, u.floor_number, u.unit_number, u.type, u.status,
                  u.owner_id, owner.email, owner.full_name,
                  u.tenant_id, tenant.id, tenant.email, tenant.full_name,
                  owner.id, u.parking_slot_id, p.slot_number
         ORDER BY u.block_name, u.floor_number, u.unit_number`,
        params
      ),
      pool.query(`
        SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE status = 'occupied')::int AS occupied,
          COUNT(*) FILTER (WHERE status = 'vacant')::int AS vacant,
          COUNT(*) FILTER (WHERE status = 'maintenance')::int AS maintenance
        FROM units
      `),
      pool.query(`
        SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE unit_id IS NULL AND status IN ('active', 'approved'))::int AS available,
          COUNT(*) FILTER (WHERE unit_id IS NOT NULL)::int AS assigned
        FROM parking_management
      `),
    ]);

    const unitMetrics = unitMetricsRes.rows[0] || {};
    const parkingMetrics = parkingMetricsRes.rows[0] || {};

    const metrics = {
      totalUnits: unitMetrics.total || 0,
      occupiedUnits: unitMetrics.occupied || 0,
      vacantUnits: unitMetrics.vacant || 0,
      maintenanceUnits: unitMetrics.maintenance || 0,
      totalParking: parkingMetrics.total || 550,
      availableParking: parkingMetrics.available || 82,
      assignedParking: parkingMetrics.assigned || 468,
      storageUnits: 120,
    };

    return res.status(200).json({
      units: unitsRes.rows,
      metrics,
    });
  } catch (error) {
    console.error('Get units error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

// @desc    Create a new unit
// @route   POST /api/units
// @access  Private (Admin / Senior Manager)
const createUnit = async (req, res) => {
  const { block_name, floor_number, unit_number, type = '2BHK', status = 'vacant' } = req.body;

  try {
    if (!block_name || !floor_number || !unit_number) {
      return res.status(400).json({ message: 'All fields are required.' });
    }

    const { rows: existing } = await pool.query(
      'SELECT id FROM units WHERE block_name = $1 AND floor_number = $2 AND unit_number = $3',
      [block_name, floor_number, unit_number]
    );

    if (existing.length > 0) {
      return res.status(400).json({ message: 'A unit with this block, floor, and number already exists.' });
    }

    const { rows } = await pool.query(
      'INSERT INTO units (block_name, floor_number, unit_number, type, status) VALUES ($1, $2, $3, $4, $5) RETURNING id',
      [block_name, floor_number, unit_number, type, status]
    );

    return res.status(201).json({
      message: 'Unit created successfully.',
      unitId: rows[0].id,
    });
  } catch (error) {
    console.error('Create unit error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

// @desc    Allocate owner, tenant, and parking slot to a unit
// @route   PUT /api/units/:id
// @access  Private (Admin / Staff)
const allocateUnit = async (req, res) => {
  const { id } = req.params;
  const { owner_id, tenant_id, parking_slot_id } = req.body;

  try {
    if (!/^\d+$/.test(String(id))) {
      return res.status(400).json({ message: 'Invalid unit ID.' });
    }
    const outcome = await withTransaction(async (client) => {
      const { rows: unitExists } = await client.query('SELECT * FROM units WHERE id = $1 FOR UPDATE', [id]);
      if (unitExists.length === 0) {
        return { statusCode: 404, message: 'Unit not found.' };
      }

      if (owner_id) {
        const { rows: owner } = await client.query('SELECT role, status FROM users WHERE id = $1', [owner_id]);
        if (owner.length === 0 || owner[0].role !== 'homeowner' || owner[0].status !== 'approved') {
          return { statusCode: 400, message: 'Selected owner must be an approved homeowner.' };
        }
      }

      if (tenant_id) {
        const { rows: tenant } = await client.query('SELECT role, status FROM users WHERE id = $1', [tenant_id]);
        if (tenant.length === 0 || tenant[0].role !== 'tenant' || tenant[0].status !== 'approved') {
          return { statusCode: 400, message: 'Selected tenant must be an approved tenant.' };
        }
      }

      if (parking_slot_id) {
        const { rows: slot } = await client.query('SELECT id, unit_id FROM parking_management WHERE id = $1', [parking_slot_id]);
        if (slot.length === 0) {
          return { statusCode: 400, message: 'Selected parking slot does not exist.' };
        }
        if (slot[0].unit_id && slot[0].unit_id !== parseInt(id, 10)) {
          return { statusCode: 400, message: 'Selected parking slot is already allocated to another unit.' };
        }
      }

      const prevOwnerId = unitExists[0].owner_id;
      const prevTenantId = unitExists[0].tenant_id;
      const blockName = unitExists[0].block_name;
      const unitNumber = unitExists[0].unit_number;

      const finalOwnerId = owner_id || null;
      const finalTenantId = tenant_id || null;
      const finalParkingSlotId = parking_slot_id || null;
      const finalStatus = finalOwnerId || finalTenantId ? 'occupied' : 'vacant';

      await client.query(
        'UPDATE units SET owner_id = $1, tenant_id = $2, parking_slot_id = $3, status = $4 WHERE id = $5',
        [finalOwnerId, finalTenantId, finalParkingSlotId, finalStatus, id]
      );

      if (finalTenantId && finalOwnerId) {
        await client.query('UPDATE users SET owner_id = $1 WHERE id = $2', [finalOwnerId, finalTenantId]);
      }

      if (finalOwnerId) {
        await client.query('UPDATE users SET building_name = $1, unit_number = $2 WHERE id = $3', [
          blockName,
          unitNumber,
          finalOwnerId,
        ]);
      }

      if (finalTenantId) {
        await client.query('UPDATE users SET building_name = $1, unit_number = $2 WHERE id = $3', [
          blockName,
          unitNumber,
          finalTenantId,
        ]);
      }

      if (prevOwnerId && prevOwnerId !== finalOwnerId) {
        const { rows: otherUnit } = await client.query(
          'SELECT block_name, unit_number FROM units WHERE (owner_id = $1 OR tenant_id = $1) AND id != $2 LIMIT 1',
          [prevOwnerId, id]
        );
        if (otherUnit.length > 0) {
          await client.query('UPDATE users SET building_name = $1, unit_number = $2 WHERE id = $3', [
            otherUnit[0].block_name,
            otherUnit[0].unit_number,
            prevOwnerId,
          ]);
        } else {
          await client.query('UPDATE users SET building_name = NULL, unit_number = NULL WHERE id = $1', [prevOwnerId]);
        }
      }

      if (prevTenantId && prevTenantId !== finalTenantId) {
        const { rows: otherUnit } = await client.query(
          'SELECT block_name, unit_number FROM units WHERE (owner_id = $1 OR tenant_id = $1) AND id != $2 LIMIT 1',
          [prevTenantId, id]
        );
        if (otherUnit.length > 0) {
          await client.query('UPDATE users SET building_name = $1, unit_number = $2 WHERE id = $3', [
            otherUnit[0].block_name,
            otherUnit[0].unit_number,
            prevTenantId,
          ]);
        } else {
          await client.query('UPDATE users SET building_name = NULL, unit_number = NULL WHERE id = $1', [prevTenantId]);
        }
      }

      await client.query("UPDATE parking_management SET unit_id = NULL WHERE unit_id = $1 AND type = 'permanent'", [id]);

      if (finalParkingSlotId) {
        await client.query('UPDATE parking_management SET unit_id = $1 WHERE id = $2', [id, finalParkingSlotId]);
      }

      return { statusCode: 200, message: 'Unit allocations updated successfully.' };
    });

    return res.status(outcome.statusCode).json({ message: outcome.message });
  } catch (error) {
    console.error('Allocate unit error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

// @desc    Get unit details for logged-in resident (Homeowner or Tenant)
// @route   GET /api/units/my-unit
// @access  Private (Homeowner / Tenant)
const getMyUnit = async (req, res) => {
  const { id: userId, role } = req.user;

  try {
    let query = '';
    let params = [];

    if (role === 'homeowner') {
      query = `
        SELECT u.*, p.slot_number AS parking_slot_number, tenant.email AS tenant_email
        FROM units u
        LEFT JOIN parking_management p ON u.parking_slot_id = p.id
        LEFT JOIN users tenant ON u.tenant_id = tenant.id
        WHERE u.owner_id = $1
      `;
      params = [userId];
    } else if (role === 'tenant') {
      query = `
        SELECT u.*, p.slot_number AS parking_slot_number, owner.email AS owner_email
        FROM units u
        LEFT JOIN parking_management p ON u.parking_slot_id = p.id
        LEFT JOIN users owner ON u.owner_id = owner.id
        WHERE u.tenant_id = $1
      `;
      params = [userId];
    } else {
      return res.status(403).json({ message: 'Access denied.' });
    }

    const { rows: units } = await pool.query(query, params);
    if (units.length === 0) {
      return res.status(404).json({ message: 'No unit associated with your account yet.' });
    }

    return res.status(200).json(units[0]);
  } catch (error) {
    console.error('Get my unit error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

// @desc    Search approved homeowners and tenants by name or email
// @route   GET /api/units/resident-users?search=&role=
// @access  Private (Admin / Staff)
async function searchResidentUsers(req, res) {
  try {
    const { search = '', role = '' } = req.query;
    const searchPattern = `%${search.trim()}%`;

    let roleCondition = "u.role IN ('homeowner', 'tenant')";
    if (role === 'homeowner') roleCondition = "u.role = 'homeowner'";
    if (role === 'tenant') roleCondition = "u.role = 'tenant'";

    const { rows: users } = await pool.query(
      `SELECT u.id, u.full_name, u.email, u.role
       FROM users u
       WHERE ${roleCondition}
         AND u.status = 'approved'
         AND (u.full_name ILIKE $1 OR u.email ILIKE $1)
       ORDER BY u.full_name ASC
       LIMIT 30`,
      [searchPattern]
    );

    return res.status(200).json(users);
  } catch (error) {
    console.error('Search resident users error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
}

// Startup helper to sync unit allocations into users table cleanly in PostgreSQL
async function syncUserUnitAllocations() {
  try {
    await pool.query(`
      UPDATE users u
      SET building_name = un.block_name, unit_number = un.unit_number
      FROM units un
      WHERE (un.owner_id = u.id OR un.tenant_id = u.id)
        AND (u.building_name IS DISTINCT FROM un.block_name OR u.unit_number IS DISTINCT FROM un.unit_number)
    `);
  } catch (err) {
    console.error('[Sync] Initial user-unit sync error:', err.message);
  }
}

module.exports = {
  getUnits,
  createUnit,
  allocateUnit,
  getMyUnit,
  searchResidentUsers,
  syncUserUnitAllocations,
};
