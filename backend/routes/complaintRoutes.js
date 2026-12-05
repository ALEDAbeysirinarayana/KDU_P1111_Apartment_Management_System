const express = require('express');
const router = express.Router();
const {
  submitComplaint,
  getMyComplaintStats,
  getComplaints,
  updateComplaintStatus,
  assignComplaint,
  updateComplaintDescription,
} = require('../controllers/complaintController');
const { verifyToken, authorizeRoles, authorizeStaffPermission } = require('../middleware/authMiddleware');

// Per-user stats for dashboard cards (must come BEFORE the generic GET /)
router.get('/my-stats', verifyToken, getMyComplaintStats);

router.post('/', verifyToken, authorizeRoles('homeowner', 'tenant'), submitComplaint);
router.get('/', verifyToken, getComplaints);
router.put(
  '/:id/status',
  verifyToken,
  authorizeStaffPermission('complaints', 'edit', { alsoAllowRoles: ['maintenance'] }),
  updateComplaintStatus
);
router.put(
  '/:id/assign',
  verifyToken,
  authorizeStaffPermission('complaints', 'edit', { alsoAllowRoles: ['maintenance'] }),
  assignComplaint
);
router.put('/:id/description', verifyToken, authorizeStaffPermission('complaints', 'edit'), updateComplaintDescription);

module.exports = router;
