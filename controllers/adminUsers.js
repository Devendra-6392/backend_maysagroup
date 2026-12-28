const crypto = require('node:crypto');
const scrypt = require('node:util').promisify(crypto.scrypt);
const { sendJson, readJsonBody, requireAdmin } = require('../config/http');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_ROLES = new Set(['SUPER_ADMIN', 'ADMIN', 'SUBADMIN', 'MANAGER', 'STAFF']);
const VALID_MODULES = new Set([
  '*',
  'dashboard',
  'bookings',
  'guests',
  'messages',
  'promo-codes',
  'properties',
  'categories',
  'locations',
  'amenities',
  'faqs',
  'settings',
  'reports',
  'users',
  'profile',
]);

const userSelect = {
  id: true,
  name: true,
  email: true,
  role: true,
  permissions: true,
  isActive: true,
  createdAt: true,
};

function sanitizePermissions(perms, role) {
  if (role === 'SUPER_ADMIN' || role === 'ADMIN') {
    return ['*'];
  }
  if (!Array.isArray(perms)) return ['dashboard', 'profile'];
  const cleaned = [...new Set(perms.map(p => String(p).trim()).filter(p => VALID_MODULES.has(p)))];
  return cleaned.length > 0 ? cleaned : ['dashboard', 'profile'];
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = await scrypt(password, salt, 64, { N: 131072, maxmem: 160 * 1024 ** 2 });
  return `${salt}:${hash.toString('hex')}`;
}

async function handleAdminUsers(req, res, db, id) {
  const admin = await requireAdmin(req, res, db, 'users');
  if (!admin) return;

  if (req.method === 'GET' && !id) {
    const users = await db.user.findMany({
      orderBy: { createdAt: 'desc' },
      select: userSelect,
    });
    return sendJson(res, 200, { users });
  }

  if (req.method === 'POST' && !id) {
    const body = await readJsonBody(req);
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const password = body.password;
    const role = VALID_ROLES.has(String(body.role || '').toUpperCase())
      ? String(body.role).toUpperCase()
      : 'MANAGER';

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
      return sendJson(res, 400, { error: 'Valid email is required' });
    }
    if (typeof password !== 'string' || password.length < 12) {
      return sendJson(res, 400, { error: 'Password must be at least 12 characters' });
    }

    const permissions = sanitizePermissions(body.permissions, role);
    const passwordHash = await hashPassword(password);

    try {
      const user = await db.user.create({
        data: {
          name: name || null,
          email,
          role,
          permissions,
          isActive: body.isActive !== false,
          passwordHash,
        },
        select: userSelect,
      });
      return sendJson(res, 201, { user });
    } catch (error) {
      if (error.code === 'P2002') {
        return sendJson(res, 409, { error: 'An admin user with this email already exists' });
      }
      throw error;
    }
  }

  if (!id || !UUID_RE.test(id)) {
    return sendJson(res, 400, { error: 'Valid user ID required' });
  }

  if (req.method === 'PUT' || req.method === 'PATCH') {
    const body = await readJsonBody(req);
    const data = {};

    if (typeof body.name === 'string') data.name = body.name.trim() || null;
    if (typeof body.email === 'string') {
      const email = body.email.trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return sendJson(res, 400, { error: 'Valid email is required' });
      }
      data.email = email;
    }
    if (typeof body.role === 'string') {
      const role = body.role.trim().toUpperCase();
      if (!VALID_ROLES.has(role)) return sendJson(res, 400, { error: 'Invalid role' });
      data.role = role;
    }
    if (Array.isArray(body.permissions) || data.role) {
      const targetRole = data.role || (await db.user.findUnique({ where: { id }, select: { role: true } }))?.role;
      data.permissions = sanitizePermissions(body.permissions, targetRole);
    }
    if (typeof body.isActive === 'boolean') {
      if (id === admin.id && body.isActive === false) {
        return sendJson(res, 400, { error: 'You cannot deactivate your own account' });
      }
      data.isActive = body.isActive;
    }
    if (typeof body.password === 'string' && body.password.length > 0) {
      if (body.password.length < 12) {
        return sendJson(res, 400, { error: 'Password must be at least 12 characters' });
      }
      data.passwordHash = await hashPassword(body.password);
    }

    try {
      const user = await db.user.update({
        where: { id },
        data,
        select: userSelect,
      });
      return sendJson(res, 200, { user });
    } catch (error) {
      if (error.code === 'P2025') return sendJson(res, 404, { error: 'Admin user not found' });
      if (error.code === 'P2002') return sendJson(res, 409, { error: 'Email already in use' });
      throw error;
    }
  }

  if (req.method === 'DELETE') {
    if (id === admin.id) {
      return sendJson(res, 400, { error: 'You cannot delete your own account' });
    }
    try {
      await db.user.delete({ where: { id } });
      return sendJson(res, 200, { ok: true });
    } catch (error) {
      if (error.code === 'P2025') return sendJson(res, 404, { error: 'Admin user not found' });
      throw error;
    }
  }

  return sendJson(res, 405, { error: 'Method not allowed' });
}

module.exports = handleAdminUsers;
