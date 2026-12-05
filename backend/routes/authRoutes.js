const express = require('express');
const router = express.Router();
const {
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
} = require('../controllers/authController');
const { verifyToken, authorizeRoles, authorizeStaffPermission } = require('../middleware/authMiddleware');

router.post('/register', register);
router.post('/login', login);
router.get('/credentials', getTestCredentials);
router.get('/homeowners', getApprovedHomeowners);
router.get('/available-units', getPublicAvailableUnits);

router.get('/pending-approvals', verifyToken, authorizeRoles('admin', 'staff', 'homeowner'), getPendingApprovals);
router.post('/approve', verifyToken, authorizeRoles('admin', 'staff', 'homeowner'), approveUser);
router.get('/admin-dashboard-stats', verifyToken, authorizeRoles('admin', 'staff'), getAdminDashboardStats);
router.get('/residents', verifyToken, authorizeRoles('admin', 'staff'), getApprovedResidents);
router.get('/resident-dashboard-stats', verifyToken, authorizeRoles('homeowner', 'tenant'), getResidentDashboardStats);
router.get('/resident-stats', verifyToken, authorizeRoles('homeowner', 'tenant'), getResidentDashboardStats);
router.put('/profile', verifyToken, updateProfile);

router.get('/users', verifyToken, authorizeRoles('admin', 'staff'), getAllUsers);
router.post('/users', verifyToken, authorizeStaffPermission('users', 'add'), adminCreateUser);
router.put('/users/:id/status', verifyToken, authorizeStaffPermission('users', 'edit'), updateUserStatus);
router.put('/users/:id', verifyToken, authorizeStaffPermission('users', 'edit'), adminUpdateUser);
router.delete('/users/:id', verifyToken, authorizeRoles('admin'), deleteUser);

module.exports = router;
