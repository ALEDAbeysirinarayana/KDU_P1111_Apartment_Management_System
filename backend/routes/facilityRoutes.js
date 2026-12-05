const express = require('express');
const router = express.Router();
const {
  reserveFacility,
  getFacilityStats,
  getReservations,
  approveReservation,
  getFacilities,
  createFacility,
  updateFacility,
  deleteFacility,
} = require('../controllers/facilityController');
const { verifyToken, authorizeRoles, authorizeStaffPermission } = require('../middleware/authMiddleware');

// Stats must come BEFORE /reservations and / to avoid route conflicts
router.get('/stats', verifyToken, getFacilityStats);
router.post('/reserve', verifyToken, authorizeRoles('homeowner', 'tenant'), reserveFacility);
router.get('/reservations', verifyToken, getReservations);
router.put('/reservations/:id/approve', verifyToken, authorizeRoles('admin', 'staff'), approveReservation);

router.get('/', verifyToken, getFacilities);
router.post('/', verifyToken, authorizeStaffPermission('facility', 'add'), createFacility);
router.put('/:id', verifyToken, authorizeStaffPermission('facility', 'edit'), updateFacility);
router.delete('/:id', verifyToken, authorizeRoles('admin'), deleteFacility);

module.exports = router;
