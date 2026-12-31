const { sendJson, readJsonBody, requireAdmin } = require('../config/http');
const { getAuthenticatedGuest } = require('./guestAuth');
const { createAdminNotification, createGuestNotification } = require('./notifications');
const { emitToAdmins, emitToConversation, emitToGuest } = require('../realtime/io');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const conversationInclude = {
  guestUser: {
    select: {
      id: true,
      firstName: true,
      lastName: true,
      email: true,
      phone: true,
      avatarUrl: true,
    },
  },
  property: {
    select: {
      id: true,
      slug: true,
      shortTitle: true,
      title: true,
    },
  },
  booking: {
    select: {
      id: true,
      bookingCode: true,
      checkIn: true,
      checkOut: true,
      status: true,
    },
  },
  messages: {
    orderBy: { createdAt: 'desc' },
    take: 1,
    include: {
      adminSender: { select: { id: true, name: true } },
    },
  },
};

const messageInclude = {
  guestSender: { select: { id: true, firstName: true, lastName: true } },
  adminSender: { select: { id: true, name: true, role: true } },
};

async function attachUnreadCount(db, conversations, unreadFromType) {
  if (conversations.length === 0) return [];
  const counts = await db.message.groupBy({
    by: ['conversationId'],
    where: {
      conversationId: { in: conversations.map(c => c.id) },
      senderType: unreadFromType,
      readAt: null,
    },
    _count: { _all: true },
  });
  const countMap = new Map(counts.map(row => [row.conversationId, row._count._all]));
  return conversations.map(c => ({
    ...c,
    lastMessage: c.messages?.[0] || null,
    unreadCount: countMap.get(c.id) || 0,
  }));
}

async function findOrCreateGuestConversation(db, guestId, payload = {}) {
  const { conversationId, propertyId, bookingId, subject } = payload;

  if (conversationId && UUID_RE.test(String(conversationId))) {
    const conv = await db.conversation.findFirst({
      where: { id: String(conversationId), guestUserId: guestId },
      include: conversationInclude,
    });
    if (conv) return conv;
  }

  let resolvedPropId = null;
  if (propertyId) {
    const prop = await db.property.findUnique({
      where: UUID_RE.test(String(propertyId)) ? { id: String(propertyId) } : { slug: String(propertyId) },
      select: { id: true },
    });
    resolvedPropId = prop?.id || null;
  }

  let resolvedBookingId = null;
  if (bookingId && UUID_RE.test(String(bookingId))) {
    const b = await db.booking.findFirst({
      where: { id: String(bookingId), guestUserId: guestId },
      select: { id: true },
    });
    resolvedBookingId = b?.id || null;
  }

  const existing = await db.conversation.findFirst({
    where: {
      guestUserId: guestId,
      ...(resolvedBookingId ? { bookingId: resolvedBookingId } : {}),
      ...(resolvedPropId && !resolvedBookingId ? { propertyId: resolvedPropId } : {}),
    },
    orderBy: { lastMessageAt: 'desc' },
    include: conversationInclude,
  });
  if (existing && !payload.forceNew) return existing;

  return db.conversation.create({
    data: {
      guestUserId: guestId,
      propertyId: resolvedPropId,
      bookingId: resolvedBookingId,
      subject:
        typeof subject === 'string' && subject.trim()
          ? subject.trim()
          : 'Maysa Property Concierge Support',
    },
    include: conversationInclude,
  });
}

async function postGuestMessage(db, guest, payload) {
  const body = typeof payload?.body === 'string' ? payload.body.trim() : '';
  if (!body) {
    return { status: 400, error: 'Message text is required' };
  }
  if (body.length > 4000) {
    return { status: 400, error: 'Message must be under 4000 characters' };
  }

  const conversation = await findOrCreateGuestConversation(db, guest.id, payload);
  const now = new Date();

  const [message] = await db.$transaction([
    db.message.create({
      data: {
        conversationId: conversation.id,
        senderType: 'GUEST',
        guestSenderId: guest.id,
        body,
      },
      include: messageInclude,
    }),
    db.conversation.update({
      where: { id: conversation.id },
      data: { lastMessageAt: now },
    }),
  ]);

  const guestName = `${guest.firstName || ''} ${guest.lastName || ''}`.trim() || guest.email;
  const eventPayload = { conversationId: conversation.id, message, conversation };
  emitToConversation(conversation.id, 'chat:message', eventPayload);
  emitToAdmins('chat:message', eventPayload);
  emitToGuest(guest.id, 'chat:message', eventPayload);

  await createAdminNotification(db, {
    type: 'NEW_MESSAGE',
    title: `New message from ${guestName}`,
    body: body.length > 110 ? `${body.slice(0, 107)}...` : body,
    link: `/admin/messages?conversationId=${conversation.id}`,
  });

  return { status: 201, conversation, message };
}

async function postAdminMessage(db, admin, payload) {
  const conversationId = String(payload?.conversationId || '').trim();
  const body = typeof payload?.body === 'string' ? payload.body.trim() : '';
  if (!UUID_RE.test(conversationId)) {
    return { status: 400, error: 'Valid conversation ID is required' };
  }
  if (!body) {
    return { status: 400, error: 'Message text is required' };
  }
  if (body.length > 4000) {
    return { status: 400, error: 'Message must be under 4000 characters' };
  }

  const conversation = await db.conversation.findUnique({
    where: { id: conversationId },
    include: conversationInclude,
  });
  if (!conversation) {
    return { status: 404, error: 'Conversation not found' };
  }

  const now = new Date();
  const [message] = await db.$transaction([
    db.message.create({
      data: {
        conversationId: conversation.id,
        senderType: 'ADMIN',
        adminSenderId: admin.id,
        body,
      },
      include: messageInclude,
    }),
    db.conversation.update({
      where: { id: conversation.id },
      data: { lastMessageAt: now },
    }),
  ]);

  const eventPayload = { conversationId: conversation.id, message, conversation };
  emitToConversation(conversation.id, 'chat:message', eventPayload);
  emitToAdmins('chat:message', eventPayload);
  emitToGuest(conversation.guestUserId, 'chat:message', eventPayload);

  await createGuestNotification(db, conversation.guestUserId, {
    type: 'NEW_MESSAGE',
    title: `Concierge replied (${admin.name || 'Maysa Property Desk'})`,
    body: body.length > 110 ? `${body.slice(0, 107)}...` : body,
    link: `/messages?conversationId=${conversation.id}`,
  });

  return { status: 201, conversation, message };
}

async function handleGuestChat(req, res, db, tail) {
  const guest = await getAuthenticatedGuest(req, db);
  if (!guest) {
    return sendJson(res, 401, { error: 'Please sign in to access Concierge Messages' });
  }

  if (req.method === 'GET' && tail === 'conversations') {
    let conversations = await db.conversation.findMany({
      where: { guestUserId: guest.id },
      orderBy: { lastMessageAt: 'desc' },
      include: conversationInclude,
    });
    if (conversations.length === 0) {
      const welcomeConv = await findOrCreateGuestConversation(db, guest.id, {
        subject: 'Maysa Property Concierge Support',
      });
      conversations = [welcomeConv];
    }
    const enriched = await attachUnreadCount(db, conversations, 'ADMIN');
    return sendJson(res, 200, { conversations: enriched });
  }

  if (req.method === 'POST' && tail === 'conversations') {
    const body = await readJsonBody(req).catch(() => ({}));
    const conv = await findOrCreateGuestConversation(db, guest.id, body);
    const [enriched] = await attachUnreadCount(db, [conv], 'ADMIN');
    return sendJson(res, 201, { conversation: enriched });
  }

  if (req.method === 'GET' && tail && tail.startsWith('conversations/') && tail.endsWith('/messages')) {
    const id = tail.slice('conversations/'.length, -'/messages'.length);
    if (!UUID_RE.test(id)) return sendJson(res, 400, { error: 'Valid conversation ID required' });

    const conv = await db.conversation.findFirst({
      where: { id, guestUserId: guest.id },
      include: conversationInclude,
    });
    if (!conv) return sendJson(res, 404, { error: 'Conversation not found' });

    const now = new Date();
    await db.message.updateMany({
      where: { conversationId: id, senderType: 'ADMIN', readAt: null },
      data: { readAt: now },
    });
    emitToConversation(id, 'chat:read', { conversationId: id, readBy: 'GUEST', readAt: now });

    const messages = await db.message.findMany({
      where: { conversationId: id },
      orderBy: { createdAt: 'asc' },
      include: messageInclude,
    });
    return sendJson(res, 200, { conversation: conv, messages });
  }

  if (req.method === 'POST' && tail === 'messages') {
    const body = await readJsonBody(req);
    const result = await postGuestMessage(db, guest, body);
    if (result.error) return sendJson(res, result.status, { error: result.error });
    return sendJson(res, 201, { conversation: result.conversation, message: result.message });
  }

  return sendJson(res, 405, { error: 'Method not allowed' });
}

async function handleAdminChat(req, res, db, tail) {
  const admin = await requireAdmin(req, res, db, 'messages');
  if (!admin) return;

  if (req.method === 'GET' && tail === 'conversations') {
    const conversations = await db.conversation.findMany({
      orderBy: { lastMessageAt: 'desc' },
      include: conversationInclude,
    });
    const enriched = await attachUnreadCount(db, conversations, 'GUEST');
    return sendJson(res, 200, { conversations: enriched });
  }

  if (req.method === 'GET' && tail && tail.startsWith('conversations/') && tail.endsWith('/messages')) {
    const id = tail.slice('conversations/'.length, -'/messages'.length);
    if (!UUID_RE.test(id)) return sendJson(res, 400, { error: 'Valid conversation ID required' });

    const conv = await db.conversation.findUnique({
      where: { id },
      include: conversationInclude,
    });
    if (!conv) return sendJson(res, 404, { error: 'Conversation not found' });

    const now = new Date();
    await db.message.updateMany({
      where: { conversationId: id, senderType: 'GUEST', readAt: null },
      data: { readAt: now },
    });
    emitToConversation(id, 'chat:read', { conversationId: id, readBy: 'ADMIN', readAt: now });

    const messages = await db.message.findMany({
      where: { conversationId: id },
      orderBy: { createdAt: 'asc' },
      include: messageInclude,
    });
    return sendJson(res, 200, { conversation: conv, messages });
  }

  if (req.method === 'POST' && tail === 'messages') {
    const body = await readJsonBody(req);
    const result = await postAdminMessage(db, admin, body);
    if (result.error) return sendJson(res, result.status, { error: result.error });
    return sendJson(res, 201, { conversation: result.conversation, message: result.message });
  }

  return sendJson(res, 405, { error: 'Method not allowed' });
}

module.exports = {
  handleGuestChat,
  handleAdminChat,
  postGuestMessage,
  postAdminMessage,
};
