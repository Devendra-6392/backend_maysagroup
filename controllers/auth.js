const crypto = require('node:crypto');
const scrypt = require('node:util').promisify(crypto.scrypt);
const { jwtSecret, jwtTtlSeconds } = require('../config/config');
const { signJwt, verifyJwt } = require('../config/jwt');

const COOKIE_NAME = 'admin_token';
const publicFields = { id: true, name: true, email: true, role: true, permissions: true };
const digest = value => crypto.createHash('sha256').update(value).digest('hex');

function derive(password, salt) {
  return scrypt(password, salt, 64, { N: 131072, maxmem: 160 * 1024 ** 2 });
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

function extractToken(req) {
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  return parseCookies(req.headers.cookie)[COOKIE_NAME] || null;
}

function isHttpsRequest(req) {
  const proto = String(req?.headers?.['x-forwarded-proto'] || '').toLowerCase();
  return proto === 'https' || Boolean(req?.socket?.encrypted) || process.env.NODE_ENV === 'production';
}

function buildCookie(token, maxAgeSeconds, req) {
  const secure = isHttpsRequest(req);
  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'Path=/',
    secure ? 'SameSite=None' : 'SameSite=Lax',
  ];
  if (typeof maxAgeSeconds === 'number') {
    parts.push(`Max-Age=${maxAgeSeconds}`);
  }
  if (secure) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

async function auth(req, res, action, db) {
  function send(status, body, extraHeaders = {}) {
    res.writeHead(status, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    });
    res.end(JSON.stringify(body));
  }

  if (action === 'me') {
    const token = extractToken(req);
    const payload = verifyJwt(token, jwtSecret);
    if (!payload || payload.type !== 'admin' || !payload.jti) {
      return send(401, { error: 'Authentication required' });
    }
    const session = await db.session.findFirst({
      where: { tokenHash: digest(payload.jti), expiresAt: { gt: new Date() } },
      select: { user: { select: publicFields } },
    });
    return session ? send(200, session) : send(401, { error: 'Invalid session' });
  }

  if (action === 'logout') {
    const token = extractToken(req);
    const payload = verifyJwt(token, jwtSecret);
    if (payload?.jti) {
      await db.session.deleteMany({ where: { tokenHash: digest(payload.jti) } });
    }
    return send(200, { ok: true }, { 'Set-Cookie': buildCookie('', 0, req) });
  }

  if (action === 'profile') {
    const token = extractToken(req);
    const payload = verifyJwt(token, jwtSecret);
    if (!payload || payload.type !== 'admin' || !payload.jti) {
      return send(401, { error: 'Authentication required' });
    }
    const session = await db.session.findFirst({
      where: { tokenHash: digest(payload.jti), expiresAt: { gt: new Date() } },
      select: { user: true },
    });
    if (!session || !session.user?.isActive) {
      return send(401, { error: 'Invalid session' });
    }

    let raw = '';
    req.setEncoding('utf8');
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 8192) return send(413, { error: 'Body too large' });
    }
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return send(400, { error: 'Invalid JSON' });
    }

    const data = {};
    if (typeof body.name === 'string') {
      const name = body.name.trim();
      if (name.length > 120) return send(400, { error: 'Name too long' });
      data.name = name || null;
    }
    if (typeof body.email === 'string') {
      const email = body.email.trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
        return send(400, { error: 'Valid email required' });
      }
      data.email = email;
    }
    if (body.newPassword) {
      if (typeof body.currentPassword !== 'string' || !body.currentPassword) {
        return send(400, { error: 'Current password is required to set a new password' });
      }
      if (typeof body.newPassword !== 'string' || body.newPassword.length < 12) {
        return send(400, { error: 'New password must be at least 12 characters' });
      }
      const [salt, expected] = session.user.passwordHash.split(':');
      const actual = await derive(body.currentPassword, salt);
      if (!expected || !crypto.timingSafeEqual(actual, Buffer.from(expected, 'hex'))) {
        return send(401, { error: 'Current password is incorrect' });
      }
      const newSalt = crypto.randomBytes(16).toString('hex');
      const newHash = await derive(body.newPassword, newSalt);
      data.passwordHash = `${newSalt}:${newHash.toString('hex')}`;
    }

    try {
      const user = await db.user.update({
        where: { id: session.user.id },
        data,
        select: publicFields,
      });
      return send(200, { user });
    } catch (error) {
      if (error.code === 'P2002') return send(409, { error: 'Email already in use' });
      throw error;
    }
  }

  let raw = '';
  req.setEncoding('utf8');
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 8192) return send(413, { error: 'Body too large' });
  }
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return send(400, { error: 'Invalid JSON' });
  }
  const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
  const password = body?.password;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 ||
      typeof password !== 'string' || !password || password.length > 1024) {
    return send(400, { error: 'Valid email and password required' });
  }

  if (action === 'signup') {
    if (password.length < 12) return send(400, { error: 'Use at least 12 characters' });
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (name.length > 120) return send(400, { error: 'Name too long' });
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = await derive(password, salt);
    try {
      const user = await db.user.create({
        data: { name: name || null, email, passwordHash: salt + ':' + hash.toString('hex') },
        select: publicFields,
      });
      return send(201, { user });
    } catch (error) {
      if (error.code === 'P2002') return send(409, { error: 'Email already registered' });
      throw error;
    }
  }

  const account = await db.user.findUnique({ where: { email } });
  const [salt, expected] = account?.passwordHash.split(':') || ['0'.repeat(32)];
  const actual = await derive(password, salt);
  if (!expected || !crypto.timingSafeEqual(actual, Buffer.from(expected, 'hex')) || account?.isActive === false) {
    return send(401, { error: 'Invalid email or password' });
  }

  const { id, name, role, permissions } = account;
  const jti = crypto.randomUUID();
  const token = signJwt({ sub: id, email, role: role || 'ADMIN', type: 'admin', jti }, jwtSecret, jwtTtlSeconds);
  const expiresAt = new Date(Date.now() + jwtTtlSeconds * 1000);
  const session = await db.session.create({
    data: { tokenHash: digest(jti), userId: id, expiresAt },
    select: { expiresAt: true },
  });

  const remember = body.remember !== false;
  const cookieHeader = buildCookie(token, remember ? jwtTtlSeconds : undefined, req);
  send(200, { user: { id, name, email, role, permissions }, token, expiresAt: session.expiresAt }, { 'Set-Cookie': cookieHeader });
}

module.exports = auth;
