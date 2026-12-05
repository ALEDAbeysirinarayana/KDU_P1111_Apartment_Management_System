const express = require('express');
const router = express.Router();
const {
  getUnits,
  createUnit,
  allocateUnit,
  getMyUnit,
  searchResidentUsers,
} = require('../controllers/unitController');
const { verifyToken, authorizeRoles, authorizeStaffPermission } = require('../middleware/authMiddleware');

// Admin/Staff routes
router.get('/', verifyToken, authorizeRoles('admin', 'staff'), getUnits);
router.post('/', verifyToken, authorizeStaffPermission('units', 'add'), createUnit);

// Search approved resident users (homeowners/tenants) for allocation dropdown
// NOTE: must come before /:id to avoid route collision
router.get('/resident-users', verifyToken, authorizeRoles('admin', 'staff'), searchResidentUsers);

router.put('/:id', verifyToken, authorizeStaffPermission('units', 'canAllocate'), allocateUnit);

// Resident route
router.get('/my-unit', verifyToken, authorizeRoles('homeowner', 'tenant'), getMyUnit);

module.exports = router;
