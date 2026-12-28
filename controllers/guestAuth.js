const crypto = require('node:crypto');
const scrypt = require('node:util').promisify(crypto.scrypt);
const { jwtSecret } = require('../config/config');
const { signJwt, verifyJwt } = require('../config/jwt');
const { sendJson, readJsonBody } = require('../config/http');

const GUEST_COOKIE_NAME = 'guest_token';
const GUEST_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
const guestFields = {
  id: true,
  firstName: true,
  lastName: true,
  email: true,
  phone: true,
  avatarUrl: true,
  isVerified: true,
  isActive: true,
  createdAt: true,
};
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
    cookies[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return cookies;
}

function extractGuestToken(req) {
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  return parseCookies(req.headers.cookie)[GUEST_COOKIE_NAME] || null;
}

function isHttpsRequest(req) {
  const proto = String(req?.headers?.['x-forwarded-proto'] || '').toLowerCase();
  return proto === 'https' || Boolean(req?.socket?.encrypted) || process.env.NODE_ENV === 'production';
}

function buildGuestCookie(token, maxAgeSeconds, req) {
  const secure = isHttpsRequest(req);
  const parts = [
    `${GUEST_COOKIE_NAME}=${encodeURIComponent(token)}`,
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

async function getAuthenticatedGuest(req, db) {
  const token = extractGuestToken(req);
  const payload = verifyJwt(token, jwtSecret);
  if (!payload || payload.type !== 'guest' || !payload.jti) return null;

  const session = await db.guestSession.findFirst({
    where: { tokenHash: digest(payload.jti), expiresAt: { gt: new Date() } },
    select: { guestUser: true },
  });
  if (!session || !session.guestUser?.isActive) return null;
  return session.guestUser;
}

async function handleGuestAuth(req, res, action, db) {
  if (action === 'me' && req.method === 'GET') {
    const guest = await getAuthenticatedGuest(req, db);
    if (!guest) return sendJson(res, 401, { error: 'Not signed in' });
    const { passwordHash, ...safeGuest } = guest;
    return sendJson(res, 200, { guest: safeGuest });
  }

  if (action === 'logout' && req.method === 'POST') {
    const token = extractGuestToken(req);
    const payload = verifyJwt(token, jwtSecret);
    if (payload?.jti) {
      await db.guestSession.deleteMany({ where: { tokenHash: digest(payload.jti) } });
    }
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': buildGuestCookie('', 0, req) });
  }

  if (action === 'profile' && req.method === 'PUT') {
    const current = await getAuthenticatedGuest(req, db);
    if (!current) return sendJson(res, 401, { error: 'Please sign in first' });

    const body = await readJsonBody(req);
    const data = {};
    if (typeof body.firstName === 'string') data.firstName = body.firstName.trim() || null;
    if (typeof body.lastName === 'string') data.lastName = body.lastName.trim() || null;
    if (typeof body.phone === 'string') data.phone = body.phone.trim() || null;
    if (typeof body.email === 'string') {
      const email = body.email.trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
        return sendJson(res, 400, { error: 'Valid email is required' });
      }
      data.email = email;
    }

    try {
      const guest = await db.guestUser.update({
        where: { id: current.id },
        data,
        select: guestFields,
      });
      return sendJson(res, 200, { guest });
    } catch (error) {
      if (error.code === 'P2002') return sendJson(res, 409, { error: 'Email already registered' });
      throw error;
    }
  }

  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed' });
  }

  const body = await readJsonBody(req);
  const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
  const password = body?.password;

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 ||
      typeof password !== 'string' || !password || password.length > 1024) {
    return sendJson(res, 400, { error: 'Valid email and password required' });
  }

  if (action === 'signup') {
    if (password.length < 8) {
      return sendJson(res, 400, { error: 'Password must be at least 8 characters' });
    }
    const firstName = typeof body.firstName === 'string' ? body.firstName.trim() || null : null;
    const lastName = typeof body.lastName === 'string' ? body.lastName.trim() || null : null;
    const phone = typeof body.phone === 'string' ? body.phone.trim() || null : null;

    const salt = crypto.randomBytes(16).toString('hex');
    const hash = await derive(password, salt);

    try {
      const guest = await db.guestUser.create({
        data: {
          firstName,
          lastName,
          email,
          phone,
          passwordHash: `${salt}:${hash.toString('hex')}`,
        },
        select: guestFields,
      });

      const jti = crypto.randomUUID();
      const token = signJwt({ sub: guest.id, email: guest.email, type: 'guest', jti }, jwtSecret, GUEST_TTL_SECONDS);
      const expiresAt = new Date(Date.now() + GUEST_TTL_SECONDS * 1000);
      await db.guestSession.create({
        data: { tokenHash: digest(jti), guestUserId: guest.id, expiresAt },
      });

      return sendJson(
        res,
        201,
        { guest, token, expiresAt },
        { 'Set-Cookie': buildGuestCookie(token, GUEST_TTL_SECONDS, req) }
      );
    } catch (error) {
      if (error.code === 'P2002') return sendJson(res, 409, { error: 'An account with this email already exists' });
      throw error;
    }
  }

  if (action === 'login') {
    const account = await db.guestUser.findUnique({ where: { email } });
    const [salt, expected] = account?.passwordHash.split(':') || ['0'.repeat(32)];
    const actual = await derive(password, salt);
    if (!expected || !crypto.timingSafeEqual(actual, Buffer.from(expected, 'hex')) || account?.isActive === false) {
      return sendJson(res, 401, { error: 'Invalid email or password' });
    }

    const jti = crypto.randomUUID();
    const token = signJwt({ sub: account.id, email: account.email, type: 'guest', jti }, jwtSecret, GUEST_TTL_SECONDS);
    const expiresAt = new Date(Date.now() + GUEST_TTL_SECONDS * 1000);
    await db.guestSession.create({
      data: { tokenHash: digest(jti), guestUserId: account.id, expiresAt },
    });

    const { passwordHash, ...safeGuest } = account;
    return sendJson(
      res,
      200,
      { guest: safeGuest, token, expiresAt },
      { 'Set-Cookie': buildGuestCookie(token, GUEST_TTL_SECONDS, req) }
    );
  }

  return sendJson(res, 404, { error: 'Not found' });
}

module.exports = { handleGuestAuth, getAuthenticatedGuest };
