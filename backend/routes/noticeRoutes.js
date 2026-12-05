const express = require('express');
const router = express.Router();
const { createNotice, getNotices, updateNotice, deleteNotice } = require('../controllers/noticeController');
const { verifyToken, authorizeRoles, authorizeStaffPermission } = require('../middleware/authMiddleware');

router.post('/', verifyToken, authorizeStaffPermission('notices', 'add'), createNotice);
router.get('/', verifyToken, getNotices);
router.put('/:id', verifyToken, authorizeStaffPermission('notices', 'edit'), updateNotice);
router.delete('/:id', verifyToken, authorizeRoles('admin'), deleteNotice);

module.exports = router;
