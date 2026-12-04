/**
 * Require an authenticated admin session (PHP $_SESSION['admin'] equivalent).
 */
function requireAdminSession(req, res, next) {
  if (!req.session || !req.session.admin) {
    return res.status(401).json({
      success: false,
      message: 'Admin session required',
    });
  }
  next();
}

/**
 * Restrict dangerous ops (e.g. manual cron runs) to super admins.
 */
function requireSuperAdmin(req, res, next) {
  if (!req.session || !req.session.admin) {
    return res.status(401).json({
      success: false,
      message: 'Admin session required',
    });
  }

  const loggedIn = req.session.loggedinAdmin || {};
  const role = String(loggedIn.role || '').toLowerCase();
  const adminId = Number(loggedIn.admin_id || loggedIn.id || 0);

  if (role === 'super' || adminId === 1) {
    return next();
  }

  return res.status(403).json({
    success: false,
    message: 'Super admin access required',
  });
}

/**
 * Strip admin_pass from loggedinAdmin before sending to client.
 */
function sanitizeLoggedInAdmin(loggedinAdmin) {
  if (!loggedinAdmin || typeof loggedinAdmin !== 'object') {
    return loggedinAdmin;
  }
  const { admin_pass: _adminPass, ...safe } = loggedinAdmin;
  return safe;
}

module.exports = { requireAdminSession, requireSuperAdmin, sanitizeLoggedInAdmin };
