const crypto = require('node:crypto');
const { jwtSecret } = require('./config');
const { verifyJwt } = require('./jwt');

const ADMIN_COOKIE_NAME = 'admin_token';
const digest = value => crypto.createHash('sha256').update(value).digest('hex');

function sendJson(res, status, body, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

async function readJsonBody(req, maxBytes = 65536) {
  let raw = '';
  req.setEncoding('utf8');
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > maxBytes) {
      const err = new Error('Body too large');
      err.statusCode = 413;
      throw err;
    }
  }
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    const err = new Error('Invalid JSON');
    err.statusCode = 400;
    throw err;
  }
}

function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    cookies[key] = decodeURIComponent(val);
  }
  return cookies;
}

function extractAdminToken(req) {
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  return parseCookies(req.headers.cookie)[ADMIN_COOKIE_NAME] || null;
}

function hasModulePermission(user, moduleKey) {
  if (!moduleKey) return true;
  if (user.role === 'SUPER_ADMIN' || user.role === 'ADMIN') return true;
  const perms = Array.isArray(user.permissions) ? user.permissions : [];
  return perms.includes('*') || perms.includes(moduleKey);
}

async function requireAdmin(req, res, db, requiredModule = null) {
  const token = extractAdminToken(req);
  const payload = verifyJwt(token, jwtSecret);
  if (!payload || payload.type !== 'admin' || !payload.jti) {
    sendJson(res, 401, { error: 'Admin authentication required' });
    return null;
  }
  const session = await db.session.findFirst({
    where: { tokenHash: digest(payload.jti), expiresAt: { gt: new Date() } },
    select: {
      user: { select: { id: true, name: true, email: true, role: true, permissions: true, isActive: true } },
    },
  });
  if (!session || !session.user?.isActive) {
    sendJson(res, 401, { error: 'Invalid or expired admin session' });
    return null;
  }
  if (!hasModulePermission(session.user, requiredModule)) {
    sendJson(res, 403, { error: 'You do not have permission for this module' });
    return null;
  }
  return session.user;
}

function slugify(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

module.exports = {
  ADMIN_COOKIE_NAME,
  sendJson,
  readJsonBody,
  extractAdminToken,
  requireAdmin,
  slugify,
};
