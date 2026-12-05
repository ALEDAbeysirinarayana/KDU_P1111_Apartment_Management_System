const { pool, withTransaction } = require('../config/db');
const { sendInvoiceEmail } = require('../utils/emailService');

// @desc    Get all bills (admin) with metrics, monthly collection, overdue list, transactions
// @route   GET /api/bills
// @access  Private
const getBills = async (req, res) => {
  const { id: userId, role } = req.user;

  try {
    if (role === 'admin' || role === 'staff') {
      const { search, status, page = 1, limit = 10 } = req.query;
      const parsedLimit = Math.max(1, Math.min(100, parseInt(limit, 10) || 10));
      const parsedPage = Math.max(1, parseInt(page, 10) || 1);
      const offset = (parsedPage - 1) * parsedLimit;

      const conditions = [];
      const params = [];

      if (search && search.trim() !== '') {
        params.push(`%${search.trim()}%`);
        const idx = params.length;
        conditions.push(
          `(b.invoice_id ILIKE $${idx} OR b.description ILIKE $${idx} OR u.block_name ILIKE $${idx} OR u.unit_number ILIKE $${idx} OR res.full_name ILIKE $${idx} OR own.full_name ILIKE $${idx})`
        );
      }

      if (status && status !== 'All') {
        params.push(status.toLowerCase());
        conditions.push(`b.status = $${params.length}`);
      }

      const whereClause = conditions.length > 0 ? 'WHERE ' + conditions.join(' AND ') : '';
      const limitIdx = params.length + 1;
      const offsetIdx = params.length + 2;

      const [billsRes, totalRes, metricsQueryRes, monthlyQueryRes, overdueQueryRes, transactionsQueryRes] =
        await Promise.all([
          pool.query(
            `SELECT b.*,
                    u.block_name, u.floor_number, u.unit_number,
                    COALESCE(res.full_name, own.full_name, 'N/A') AS resident_name
             FROM bills b
             JOIN units u ON b.unit_id = u.id
             LEFT JOIN users res ON u.tenant_id = res.id
             LEFT JOIN users own ON u.owner_id = own.id
             ${whereClause}
             ORDER BY b.created_at DESC
             LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
            [...params, parsedLimit, offset]
          ),
          pool.query(
            `SELECT COUNT(*)::int AS count
             FROM bills b
             JOIN units u ON b.unit_id = u.id
             LEFT JOIN users res ON u.tenant_id = res.id
             LEFT JOIN users own ON u.owner_id = own.id
             ${whereClause}`,
            params
          ),
          pool.query(`
            SELECT
              COUNT(*)::int AS "totalInvoices",
              COALESCE(SUM(CASE WHEN status = 'paid' THEN amount ELSE 0 END), 0)::float AS "paymentsCollected",
              COALESCE(SUM(CASE WHEN status = 'unpaid' THEN amount ELSE 0 END), 0)::float AS "pendingAmount",
              COUNT(*) FILTER (WHERE status = 'unpaid')::int AS "pendingCount",
              COALESCE(SUM(CASE WHEN status = 'unpaid' AND due_date < CURRENT_DATE THEN amount ELSE 0 END), 0)::float AS "overdueAmount",
              COUNT(*) FILTER (WHERE status = 'unpaid' AND due_date < CURRENT_DATE)::int AS "overdueCount"
            FROM bills
          `),
          pool.query(`
            SELECT
              TO_CHAR(paid_at, 'Mon') AS month,
              TO_CHAR(paid_at, 'YYYY-MM') AS month_key,
              COALESCE(SUM(amount), 0)::float AS collected
            FROM bills
            WHERE status = 'paid' AND paid_at >= NOW() - INTERVAL '6 months'
            GROUP BY month_key, month
            ORDER BY month_key ASC
          `),
          pool.query(`
            SELECT b.id, b.invoice_id, b.amount, b.due_date, b.description,
                   u.block_name, u.unit_number,
                   COALESCE(res.full_name, own.full_name, 'Resident') AS resident_name,
                   (CURRENT_DATE - b.due_date)::int AS days_overdue
            FROM bills b
            JOIN units u ON b.unit_id = u.id
            LEFT JOIN users res ON u.tenant_id = res.id
            LEFT JOIN users own ON u.owner_id = own.id
            WHERE b.status = 'unpaid' AND b.due_date < CURRENT_DATE
            ORDER BY b.due_date ASC
            LIMIT 5
          `),
          pool.query(`
            SELECT pt.*,
                   b.invoice_id, b.description,
                   u.block_name, u.unit_number,
                   COALESCE(res.full_name, own.full_name, 'N/A') AS resident_name
            FROM payment_transactions pt
            JOIN bills b ON pt.bill_id = b.id
            JOIN units u ON pt.unit_id = u.id
            LEFT JOIN users res ON u.tenant_id = res.id
            LEFT JOIN users own ON u.owner_id = own.id
            ORDER BY pt.created_at DESC
            LIMIT 10
          `),
        ]);

      const metricsRes = metricsQueryRes.rows[0] || {};

      return res.status(200).json({
        bills: billsRes.rows,
        total: totalRes.rows[0]?.count || 0,
        page: parsedPage,
        metrics: {
          totalInvoices: metricsRes.totalInvoices || 0,
          paymentsCollected: parseFloat(metricsRes.paymentsCollected || 0),
          pendingAmount: parseFloat(metricsRes.pendingAmount || 0),
          pendingCount: metricsRes.pendingCount || 0,
          overdueAmount: parseFloat(metricsRes.overdueAmount || 0),
          overdueCount: metricsRes.overdueCount || 0,
        },
        monthlyCollection: monthlyQueryRes.rows,
        overdueList: overdueQueryRes.rows,
        transactions: transactionsQueryRes.rows,
      });
    } else {
      const unitQuery =
        role === 'homeowner'
          ? 'SELECT id FROM units WHERE owner_id = $1'
          : 'SELECT id FROM units WHERE tenant_id = $1';
      const { rows: units } = await pool.query(unitQuery, [userId]);
      if (units.length === 0) return res.status(200).json({ bills: [], metrics: {}, transactions: [] });

      const unitIds = units.map((u) => u.id);

      const [billsRes, metricsRes, unpaidBillsRes, transactionsRes] = await Promise.all([
        pool.query('SELECT * FROM bills WHERE unit_id = ANY($1::int[]) ORDER BY due_date DESC', [unitIds]),
        pool.query(
          `SELECT
             COUNT(*)::int AS "totalInvoices",
             COALESCE(SUM(CASE WHEN status = 'paid' THEN amount ELSE 0 END), 0)::float AS "totalPaid",
             COALESCE(SUM(CASE WHEN status = 'unpaid' THEN amount ELSE 0 END), 0)::float AS "pendingAmount",
             COUNT(*) FILTER (WHERE status = 'unpaid')::int AS "pendingCount",
             COALESCE(SUM(CASE WHEN status = 'unpaid' AND due_date < CURRENT_DATE THEN amount ELSE 0 END), 0)::float AS "overdueAmount",
             COUNT(*) FILTER (WHERE status = 'unpaid' AND due_date < CURRENT_DATE)::int AS "overdueCount"
           FROM bills WHERE unit_id = ANY($1::int[])`,
          [unitIds]
        ),
        pool.query(
          "SELECT * FROM bills WHERE unit_id = ANY($1::int[]) AND status = 'unpaid' ORDER BY due_date ASC LIMIT 1",
          [unitIds]
        ),
        pool.query(
          `SELECT pt.*, b.invoice_id, b.description
           FROM payment_transactions pt
           JOIN bills b ON pt.bill_id = b.id
           WHERE pt.unit_id = ANY($1::int[])
           ORDER BY pt.created_at DESC
           LIMIT 20`,
          [unitIds]
        ),
      ]);

      const metrics = metricsRes.rows[0] || {};
      const unpaidBills = unpaidBillsRes.rows;

      return res.status(200).json({
        bills: billsRes.rows,
        metrics: {
          totalInvoices: metrics.totalInvoices || 0,
          totalPaid: parseFloat(metrics.totalPaid || 0),
          pendingAmount: parseFloat(metrics.pendingAmount || 0),
          pendingCount: metrics.pendingCount || 0,
          overdueAmount: parseFloat(metrics.overdueAmount || 0),
          overdueCount: metrics.overdueCount || 0,
          outstandingAmount: parseFloat(metrics.pendingAmount || 0),
          nextDueDate: unpaidBills.length > 0 ? unpaidBills[0].due_date : null,
          nextDueBillId: unpaidBills.length > 0 ? unpaidBills[0].id : null,
          nextDueAmount: unpaidBills.length > 0 ? parseFloat(unpaidBills[0].amount) : 0,
        },
        transactions: transactionsRes.rows,
      });
    }
  } catch (error) {
    console.error('Get bills error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

// @desc    Create a bill / invoice
// @route   POST /api/bills
// @access  Private (Admin / Senior Manager)
const createBill = async (req, res) => {
  const { unit_id, amount, description, due_date, payment_method = 'Bank Transfer' } = req.body;

  try {
    if (!unit_id || amount === undefined || amount === null || !description || !due_date) {
      return res.status(400).json({ message: 'All fields are required.' });
    }

    const numericAmount = parseFloat(amount);
    if (Number.isNaN(numericAmount) || numericAmount <= 0) {
      return res.status(400).json({ message: 'Amount must be a positive number.' });
    }

    const { rows: unit } = await pool.query('SELECT id FROM units WHERE id = $1', [unit_id]);
    if (unit.length === 0) {
      return res.status(404).json({ message: 'Unit not found.' });
    }

    const { billId, invId } = await withTransaction(async (client) => {
      const { rows } = await client.query(
        "INSERT INTO bills (unit_id, amount, description, due_date, status, payment_method) VALUES ($1, $2, $3, $4, 'unpaid', $5) RETURNING id",
        [unit_id, numericAmount, description, due_date, payment_method]
      );
      const createdId = rows[0].id;
      const invoiceId = `INV-${String(createdId).padStart(4, '0')}`;
      await client.query('UPDATE bills SET invoice_id = $1 WHERE id = $2', [invoiceId, createdId]);
      return { billId: createdId, invId: invoiceId };
    });

    const { rows: unitDetails } = await pool.query(
      `SELECT u.block_name, u.floor_number, u.unit_number,
              COALESCE(tenant.full_name, owner.full_name, MAX(u_user.full_name), tenant.email, owner.email, MAX(u_user.email)) AS resident_name,
              COALESCE(tenant.email, owner.email, MAX(u_user.email)) AS resident_email
       FROM units u
       LEFT JOIN users owner ON u.owner_id = owner.id
       LEFT JOIN users tenant ON u.tenant_id = tenant.id
       LEFT JOIN users u_user ON (u_user.unit_number = u.unit_number AND u_user.status = 'approved')
       WHERE u.id = $1
       GROUP BY u.id, u.block_name, u.floor_number, u.unit_number, tenant.full_name, owner.full_name, tenant.email, owner.email
       LIMIT 1`,
      [unit_id]
    );

    if (unitDetails.length > 0 && unitDetails[0].resident_email) {
      const uInfo = `${unitDetails[0].block_name} – Floor ${unitDetails[0].floor_number} – Unit ${unitDetails[0].unit_number}`;
      sendInvoiceEmail({
        email: unitDetails[0].resident_email,
        residentName: unitDetails[0].resident_name,
        invoiceId: invId,
        amount: numericAmount,
        description,
        dueDate: due_date,
        unitInfo: uInfo,
        paymentMethod: payment_method,
      }).catch((err) => console.error('[Email] Invoice notification failed:', err.message));
    }

    return res.status(201).json({
      message: 'Invoice created successfully.',
      billId,
      invoiceId: invId,
    });
  } catch (error) {
    console.error('Create bill error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

// @desc    Update bill status (admin/staff mark as paid/unpaid)
// @route   PUT /api/bills/:id/status
// @access  Private (Admin / Staff)
const updateBillStatus = async (req, res) => {
  const { id } = req.params;
  const { status, payment_method = 'Bank Transfer', notes = '' } = req.body;

  try {
    if (!['paid', 'unpaid'].includes(status)) {
      return res.status(400).json({ message: 'Valid status (paid/unpaid) is required.' });
    }

    const result = await withTransaction(async (client) => {
      const { rows: bill } = await client.query('SELECT * FROM bills WHERE id = $1 FOR UPDATE', [id]);
      if (bill.length === 0) return { notFound: true };

      const targetBill = bill[0];
      const paidAt = status === 'paid' ? new Date() : null;

      await client.query(
        'UPDATE bills SET status = $1, payment_method = $2, paid_at = $3 WHERE id = $4',
        [status, payment_method, paidAt, id]
      );

      if (status === 'paid' && targetBill.status !== 'paid') {
        const txId = `TRX-${Date.now().toString().slice(-6)}-${id}`;
        const { rows: unit } = await client.query('SELECT owner_id, tenant_id FROM units WHERE id = $1', [targetBill.unit_id]);
        const residentId = unit[0]?.owner_id || unit[0]?.tenant_id || req.user.id;

        await client.query(
          `INSERT INTO payment_transactions (transaction_id, bill_id, unit_id, user_id, amount, method, status, notes)
           VALUES ($1, $2, $3, $4, $5, $6, 'successful', $7)
           ON CONFLICT (transaction_id) DO NOTHING`,
          [txId, id, targetBill.unit_id, residentId, targetBill.amount, payment_method, notes || null]
        );
      }

      return { ok: true };
    });

    if (result.notFound) {
      return res.status(404).json({ message: 'Bill not found.' });
    }

    return res.status(200).json({ message: `Bill status updated to ${status}.` });
  } catch (error) {
    console.error('Update bill status error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

// @desc    Delete a bill
// @route   DELETE /api/bills/:id
// @access  Private (Admin only)
const deleteBill = async (req, res) => {
  const { id } = req.params;
  try {
    const result = await withTransaction(async (client) => {
      const { rows: bill } = await client.query('SELECT id FROM bills WHERE id = $1', [id]);
      if (bill.length === 0) return { notFound: true };
      await client.query('DELETE FROM payment_transactions WHERE bill_id = $1', [id]);
      await client.query('DELETE FROM bills WHERE id = $1', [id]);
      return { ok: true };
    });

    if (result.notFound) {
      return res.status(404).json({ message: 'Bill not found.' });
    }
    return res.status(200).json({ message: 'Invoice deleted.' });
  } catch (error) {
    console.error('Delete bill error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

// @desc    Pay a bill (resident simulated payment recording)
// @route   PUT /api/bills/:id/pay
// @access  Private (Homeowner / Tenant)
const payBill = async (req, res) => {
  const { id } = req.params;
  const { id: userId, role } = req.user;
  const { payment_method = 'Online Payment' } = req.body;

  const allowedMethods = ['Bank Transfer', 'Online Payment', 'Card', 'Cash'];
  const safeMethod = allowedMethods.includes(payment_method) ? payment_method : 'Online Payment';

  try {
    if (!/^\d+$/.test(String(id))) {
      return res.status(400).json({ message: 'Invalid bill ID.' });
    }
    const unitQuery = role === 'homeowner' ? 'SELECT id FROM units WHERE owner_id = $1' : 'SELECT id FROM units WHERE tenant_id = $1';
    const { rows: units } = await pool.query(unitQuery, [userId]);
    const unitIds = units.map((u) => u.id);

    const result = await withTransaction(async (client) => {
      const { rows: bill } = await client.query('SELECT * FROM bills WHERE id = $1 FOR UPDATE', [id]);
      if (bill.length === 0) return { status: 404, message: 'Bill not found.' };

      const targetBill = bill[0];
      if (unitIds.length === 0 || !unitIds.includes(targetBill.unit_id)) {
        return { status: 403, message: 'Permission denied.' };
      }
      if (targetBill.status === 'paid') {
        return { status: 400, message: 'Bill is already paid.' };
      }

      await client.query("UPDATE bills SET status = 'paid', payment_method = $1, paid_at = NOW() WHERE id = $2", [
        safeMethod,
        id,
      ]);

      const txId = `TRX-${Date.now().toString().slice(-6)}-${id}`;
      await client.query(
        `INSERT INTO payment_transactions (transaction_id, bill_id, unit_id, user_id, amount, method, status, notes)
         VALUES ($1, $2, $3, $4, $5, $6, 'successful', $7)
         ON CONFLICT (transaction_id) DO NOTHING`,
        [txId, id, targetBill.unit_id, userId, targetBill.amount, safeMethod, 'Recorded via resident portal']
      );

      return { status: 200, message: 'Payment successful.' };
    });

    return res.status(result.status).json({ message: result.message });
  } catch (error) {
    console.error('Pay bill error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

// @desc    Get all payment transactions
// @route   GET /api/bills/transactions
// @access  Private (Admin / Staff)
const getTransactions = async (req, res) => {
  try {
    const { rows: transactions } = await pool.query(`
      SELECT pt.*,
             b.invoice_id, b.description,
             u.block_name, u.unit_number,
             COALESCE(res.full_name, own.full_name, 'N/A') AS resident_name
      FROM payment_transactions pt
      JOIN bills b ON pt.bill_id = b.id
      JOIN units u ON pt.unit_id = u.id
      LEFT JOIN users res ON u.tenant_id = res.id
      LEFT JOIN users own ON u.owner_id = own.id
      ORDER BY pt.created_at DESC
      LIMIT 50
    `);
    return res.status(200).json(transactions);
  } catch (error) {
    console.error('Get transactions error:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

module.exports = {
  createBill,
  getBills,
  payBill,
  updateBillStatus,
  deleteBill,
  getTransactions,
};
