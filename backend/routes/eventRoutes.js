const express = require('express');
const router = express.Router();
const {
  getEvents,
  createEvent,
  updateEvent,
  deleteEvent,
  getRegistrations,
  updateAttendance,
  registerForEvent,
  unregisterFromEvent,
  getMyRegistrations,
} = require('../controllers/eventController');
const { verifyToken, authorizeRoles, authorizeStaffPermission } = require('../middleware/authMiddleware');

// Event routes
router.get('/', verifyToken, getEvents);
router.post('/', verifyToken, authorizeStaffPermission('events', 'add'), createEvent);
router.put('/:id', verifyToken, authorizeStaffPermission('events', 'edit'), updateEvent);
router.delete('/:id', verifyToken, authorizeRoles('admin'), deleteEvent);

// Registration routes for Admins/Staff/Maintenance
router.get('/registrations', verifyToken, authorizeRoles('admin', 'staff', 'maintenance'), getRegistrations);
router.put(
  '/registrations/:id/attendance',
  verifyToken,
  authorizeStaffPermission('events', 'add', { alsoAllowRoles: ['maintenance'] }),
  updateAttendance
);

// Resident action routes
router.get('/my-registrations', verifyToken, authorizeRoles('homeowner', 'tenant'), getMyRegistrations);
router.post('/:id/register', verifyToken, authorizeRoles('homeowner', 'tenant'), registerForEvent);
router.post('/:id/unregister', verifyToken, authorizeRoles('homeowner', 'tenant'), unregisterFromEvent);

module.exports = router;
