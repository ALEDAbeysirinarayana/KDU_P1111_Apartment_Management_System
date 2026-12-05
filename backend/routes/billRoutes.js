const express = require('express');
const router = express.Router();
const {
  createBill,
  getBills,
  payBill,
  updateBillStatus,
  deleteBill,
  getTransactions,
} = require('../controllers/billController');
const { verifyToken, authorizeRoles, authorizeStaffPermission } = require('../middleware/authMiddleware');

router.get('/transactions', verifyToken, authorizeRoles('admin', 'staff'), getTransactions);
router.get('/', verifyToken, getBills);
router.post('/', verifyToken, authorizeStaffPermission('bills', 'add'), createBill);
router.put('/:id/pay', verifyToken, authorizeRoles('homeowner', 'tenant'), payBill);
router.put('/:id/status', verifyToken, authorizeStaffPermission('bills', 'edit'), updateBillStatus);
router.delete('/:id', verifyToken, authorizeRoles('admin'), deleteBill);

module.exports = router;
