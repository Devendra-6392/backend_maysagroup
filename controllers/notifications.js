const { sendJson, readJsonBody, requireAdmin } = require('../config/http');
const { getAuthenticatedGuest } = require('./guestAuth');
const { emitToAdmins, emitToGuest } = require('../realtime/io');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function createAdminNotification(db, { type, title, body, link = null }) {
  const notification = await db.notification.create({
    data: {
      audience: 'ADMIN',
      type,
      title,
      body,
      link,
    },
  });
  emitToAdmins('notification:new', { notification });
  return notification;
}

async function createGuestNotification(db, recipientGuestId, { type, title, body, link = null }) {
  if (!recipientGuestId) return null;
  const notification = await db.notification.create({
    data: {
      audience: 'GUEST',
      recipientGuestId,
      type,
      title,
      body,
      link,
    },
  });
  emitToGuest(recipientGuestId, 'notification:new', { notification });
  return notification;
}

async function handleAdminNotifications(req, res, db, tail) {
  const admin = await requireAdmin(req, res, db);
  if (!admin) return;

  if (req.method === 'GET' && !tail) {
    const where = {
      audience: 'ADMIN',
      OR: [{ recipientAdminId: null }, { recipientAdminId: admin.id }],
    };
    const [notifications, unreadCount] = await Promise.all([
      db.notification.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: 30,
      }),
      db.notification.count({
        where: { ...where, isRead: false },
      }),
    ]);
    return sendJson(res, 200, { notifications, unreadCount });
  }

  if ((req.method === 'PATCH' || req.method === 'POST') && tail === 'read') {
    const body = await readJsonBody(req).catch(() => ({}));
    const now = new Date();
    const baseWhere = {
      audience: 'ADMIN',
      OR: [{ recipientAdminId: null }, { recipientAdminId: admin.id }],
      isRead: false,
    };

    if (body.id && UUID_RE.test(String(body.id))) {
      await db.notification.updateMany({
        where: { ...baseWhere, id: String(body.id) },
        data: { isRead: true, readAt: now },
      });
    } else {
      await db.notification.updateMany({
        where: baseWhere,
        data: { isRead: true, readAt: now },
      });
    }

    const unreadCount = await db.notification.count({ where: baseWhere });
    return sendJson(res, 200, { ok: true, unreadCount });
  }

  return sendJson(res, 405, { error: 'Method not allowed' });
}

async function handleGuestNotifications(req, res, db, tail) {
  const guest = await getAuthenticatedGuest(req, db);

  if (req.method === 'GET' && !tail) {
    if (!guest) {
      return sendJson(res, 200, { notifications: [], unreadCount: 0 });
    }
    const where = { audience: 'GUEST', recipientGuestId: guest.id };
    const [notifications, unreadCount] = await Promise.all([
      db.notification.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: 30,
      }),
      db.notification.count({ where: { ...where, isRead: false } }),
    ]);
    return sendJson(res, 200, { notifications, unreadCount });
  }

  if (!guest) {
    return sendJson(res, 401, { error: 'Please sign in to manage notifications' });
  }

  if ((req.method === 'PATCH' || req.method === 'POST') && tail === 'read') {
    const body = await readJsonBody(req).catch(() => ({}));
    const now = new Date();
    const baseWhere = { audience: 'GUEST', recipientGuestId: guest.id, isRead: false };

    if (body.id && UUID_RE.test(String(body.id))) {
      await db.notification.updateMany({
        where: { ...baseWhere, id: String(body.id) },
        data: { isRead: true, readAt: now },
      });
    } else {
      await db.notification.updateMany({
        where: baseWhere,
        data: { isRead: true, readAt: now },
      });
    }

    const unreadCount = await db.notification.count({ where: baseWhere });
    return sendJson(res, 200, { ok: true, unreadCount });
  }

  return sendJson(res, 405, { error: 'Method not allowed' });
}

module.exports = {
  createAdminNotification,
  createGuestNotification,
  handleAdminNotifications,
  handleGuestNotifications,
};
