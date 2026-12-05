const jwt = require('jsonwebtoken');
const { pool } = require('../config/db');
require('dotenv').config();

function getJwtSecret() {
  const secret = process.env.JWT_SECRET;
  if (secret && secret.trim().length >= 16) {
    return secret;
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error('FATAL: JWT_SECRET environment variable must be set (minimum 16 characters) in production.');
  }
  return 'dev_only_local_jwt_secret_do_not_use_in_production';
}

const STAFF_PERMISSIONS = {
  users: {
    admin_staff:    { view: true, add: true,  edit: false, delete: false, canApprove: true,  canReject: false, canAddAdmin: false },
    senior_manager: { view: true, add: true,  edit: true,  delete: false, canApprove: true,  canReject: true,  canAddAdmin: false },
  },
  residents: {
    admin_staff:    { view: true, add: true,  edit: false, delete: false },
    senior_manager: { view: true, add: true,  edit: true,  delete: false },
  },
  units: {
    admin_staff:    { view: true, add: false, edit: false, delete: false, canAllocate: true },
    senior_manager: { view: true, add: true,  edit: true,  delete: false, canAllocate: true },
  },
  complaints: {
    admin_staff:    { view: true, add: false, edit: false, delete: false },
    senior_manager: { view: true, add: false, edit: true,  delete: false },
  },
  facility: {
    admin_staff:    { view: true, add: true,  edit: false, delete: false, canAllocateParking: true },
    senior_manager: { view: true, add: true,  edit: true,  delete: false, canAllocateParking: true },
  },
  events: {
    admin_staff:    { view: true, add: true,  edit: false, delete: false },
    senior_manager: { view: true, add: true,  edit: true,  delete: false },
  },
  notices: {
    admin_staff:    { view: true, add: true,  edit: true,  delete: false },
    senior_manager: { view: true, add: true,  edit: true,  delete: false },
  },
  bills: {
    admin_staff:    { view: true, add: false, edit: true,  delete: false },
    senior_manager: { view: true, add: true,  edit: true,  delete: false },
  },
};

function normalizeSubRole(subRole) {
  if (!subRole) return 'admin_staff';
  if (subRole === 'junior_manager' || subRole === 'senior_manager') return 'senior_manager';
  return 'admin_staff';
}

function hasStaffPermission(user, page, action) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (user.role !== 'staff') return false;
  const sub = normalizeSubRole(user.sub_role);
  return Boolean(STAFF_PERMISSIONS[page]?.[sub]?.[action]);
}

const verifyToken = async (req, res, next) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1]; // Expecting "Bearer <token>"

  if (!token) {
    return res.status(401).json({ message: 'Access denied. No token provided.' });
  }

  try {
    const decoded = jwt.verify(token, getJwtSecret());

    // Verify user still exists and is active (prevents suspended/rejected users from using old tokens)
    const { rows } = await pool.query(
      'SELECT id, email, role, sub_role, status, full_name FROM users WHERE id = $1',
      [decoded.id]
    );

    if (rows.length === 0) {
      return res.status(401).json({ message: 'Invalid token. Account no longer exists.' });
    }

    const dbUser = rows[0];
    if (dbUser.status === 'suspended') {
      return res.status(403).json({ message: 'Your account has been suspended. Please contact management.' });
    }
    if (dbUser.status !== 'approved') {
      return res.status(403).json({ message: 'Your account is not active.' });
    }

    req.user = {
      id: dbUser.id,
      email: dbUser.email,
      role: dbUser.role,
      sub_role: dbUser.sub_role || null,
      full_name: dbUser.full_name || null,
      status: dbUser.status,
    };
    next();
  } catch (error) {
    if (error.name === 'JsonWebTokenError' || error.name === 'TokenExpiredError' || error.name === 'NotBeforeError') {
      return res.status(401).json({ message: 'Invalid or expired token.' });
    }
    console.error('Auth middleware error:', error.message);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

const authorizeRoles = (...roles) => {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ message: 'Forbidden. You do not have permission to access this resource.' });
    }
    next();
  };
};

/**
 * Enforces staff sub-role permissions on Admin/Staff routes, while allowing
 * other explicitly permitted roles (e.g., maintenance on complaints).
 */
const authorizeStaffPermission = (page, action, { alsoAllowRoles = [] } = {}) => {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ message: 'Authentication required.' });
    }
    if (req.user.role === 'admin') return next();
    if (alsoAllowRoles.includes(req.user.role)) return next();
    if (req.user.role === 'staff' && hasStaffPermission(req.user, page, action)) {
      return next();
    }
    return res.status(403).json({
      message: `Forbidden. Your role does not have permission to ${action} ${page}.`,
    });
  };
};

module.exports = {
  getJwtSecret,
  verifyToken,
  authorizeRoles,
  authorizeStaffPermission,
  hasStaffPermission,
  normalizeSubRole,
};
