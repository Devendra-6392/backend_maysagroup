const { sendJson, readJsonBody, requireAdmin } = require('../config/http');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const guestSelect = {
  id: true,
  firstName: true,
  lastName: true,
  email: true,
  phone: true,
  avatarUrl: true,
  isVerified: true,
  isActive: true,
  createdAt: true,
  _count: {
    select: {
      bookings: true,
      wishlists: true,
      reviews: true,
    },
  },
};

async function handleGuests(req, res, db, id) {
  const admin = await requireAdmin(req, res, db, 'guests');
  if (!admin) return;

  if (req.method === 'GET' && !id) {
    const guests = await db.guestUser.findMany({
      orderBy: { createdAt: 'desc' },
      select: guestSelect,
    });
    return sendJson(res, 200, { guests });
  }

  if (!id || !UUID_RE.test(id)) {
    return sendJson(res, 400, { error: 'Valid guest ID required' });
  }

  if (req.method === 'PATCH' || req.method === 'PUT') {
    const body = await readJsonBody(req);
    const data = {};
    if (typeof body.isActive === 'boolean') data.isActive = body.isActive;
    if (typeof body.isVerified === 'boolean') data.isVerified = body.isVerified;

    try {
      const guest = await db.guestUser.update({
        where: { id },
        data,
        select: guestSelect,
      });
      return sendJson(res, 200, { guest });
    } catch (error) {
      if (error.code === 'P2025') return sendJson(res, 404, { error: 'Guest not found' });
      throw error;
    }
  }

  return sendJson(res, 405, { error: 'Method not allowed' });
}

module.exports = handleGuests;
