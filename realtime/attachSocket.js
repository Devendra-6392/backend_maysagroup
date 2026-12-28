const crypto = require('node:crypto');
const { Server } = require('socket.io');
const { jwtSecret } = require('../config/config');
const { verifyJwt } = require('../config/jwt');
const { ADMIN_COOKIE_NAME } = require('../config/http');
const { postAdminMessage, postGuestMessage } = require('../controllers/chat');
const { setIo } = require('./io');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GUEST_COOKIE_NAME = 'guest_token';
const digest = value => crypto.createHash('sha256').update(value).digest('hex');

function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader) return cookies;
  for (const part of String(cookieHeader).split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    cookies[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return cookies;
}

async function resolveSocketActor(socket, db) {
  const cookies = parseCookies(socket.handshake.headers?.cookie);
  const auth = socket.handshake.auth || {};
  const audience = auth.audience === 'admin' ? 'admin' : 'guest';

  if (audience === 'admin') {
    const token = auth.token || cookies[ADMIN_COOKIE_NAME];
    const payload = verifyJwt(token, jwtSecret);
    if (!payload || payload.type !== 'admin' || !payload.jti) return null;
    const session = await db.session.findFirst({
      where: { tokenHash: digest(payload.jti), expiresAt: { gt: new Date() } },
      select: {
        user: {
          select: { id: true, name: true, email: true, role: true, permissions: true, isActive: true },
        },
      },
    });
    if (!session?.user?.isActive) return null;
    return { type: 'ADMIN', user: session.user };
  }

  const token = auth.token || cookies[GUEST_COOKIE_NAME];
  const payload = verifyJwt(token, jwtSecret);
  if (!payload || payload.type !== 'guest' || !payload.jti) return null;
  const session = await db.guestSession.findFirst({
    where: { tokenHash: digest(payload.jti), expiresAt: { gt: new Date() } },
    select: {
      guestUser: {
        select: { id: true, firstName: true, lastName: true, email: true, isActive: true },
      },
    },
  });
  if (!session?.guestUser?.isActive) return null;
  return { type: 'GUEST', guest: session.guestUser };
}

function attachSocket(httpServer, db) {
  const io = new Server(httpServer, {
    cors: {
      origin: true,
      credentials: true,
    },
  });

  setIo(io);

  io.use(async (socket, next) => {
    try {
      const actor = await resolveSocketActor(socket, db);
      if (!actor) {
        return next(new Error('Unauthorized'));
      }
      socket.data.actor = actor;
      return next();
    } catch (err) {
      return next(err);
    }
  });

  io.on('connection', socket => {
    const actor = socket.data.actor;
    if (actor.type === 'ADMIN') {
      socket.join('admins');
      socket.join(`admin:${actor.user.id}`);
    } else {
      socket.join(`guest:${actor.guest.id}`);
    }

    socket.on('chat:join', async (payload = {}) => {
      const convId = String(payload.conversationId || '');
      if (!UUID_RE.test(convId)) return;
      if (actor.type === 'ADMIN') {
        socket.join(`conv:${convId}`);
        return;
      }
      const owned = await db.conversation.findFirst({
        where: { id: convId, guestUserId: actor.guest.id },
        select: { id: true },
      });
      if (owned) socket.join(`conv:${convId}`);
    });

    socket.on('chat:leave', (payload = {}) => {
      const convId = String(payload.conversationId || '');
      if (UUID_RE.test(convId)) {
        socket.leave(`conv:${convId}`);
      }
    });

    socket.on('chat:typing', (payload = {}) => {
      const convId = String(payload.conversationId || '');
      if (!UUID_RE.test(convId)) return;
      socket.to(`conv:${convId}`).emit('chat:typing', {
        conversationId: convId,
        senderType: actor.type,
        isTyping: Boolean(payload.isTyping),
      });
    });

    socket.on('chat:send', async (payload = {}, ack) => {
      try {
        const res =
          actor.type === 'ADMIN'
            ? await postAdminMessage(db, actor.user, payload)
            : await postGuestMessage(db, actor.guest, payload);
        if (typeof ack === 'function') {
          if (res.error) {
            ack({ ok: false, error: res.error });
          } else {
            socket.join(`conv:${res.conversation.id}`);
            ack({ ok: true, conversation: res.conversation, message: res.message });
          }
        }
      } catch (err) {
        if (typeof ack === 'function') {
          ack({ ok: false, error: err.message || 'Failed to send message' });
        }
      }
    });
  });

  const origClose = httpServer.close.bind(httpServer);
  httpServer.close = cb => {
    setIo(null);
    httpServer.close = origClose;
    io.disconnectSockets(true);
    if (typeof httpServer.closeAllConnections === 'function') {
      httpServer.closeAllConnections();
    }
    return io.close(cb);
  };

  return io;
}

module.exports = attachSocket;
