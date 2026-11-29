'use strict';

const { ADMIN_ROLES, permissionsForRole } = require('./permissions');

function canGrantBadges(req) {
  const perms = permissionsForRole(req.adminUser.role);
  return (
    perms.includes('content:moderate') ||
    perms.includes('users:verify') ||
    req.adminUser.role === ADMIN_ROLES.super_admin
  );
}

module.exports = { canGrantBadges };
