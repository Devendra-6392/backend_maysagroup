const { sendJson, readJsonBody, requireAdmin } = require('../config/http');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MS_PER_DAY = 1000 * 60 * 60 * 24;

function parseDate(str) {
  if (!str || !/^\d{4}-\d{2}-\d{2}$/.test(String(str))) return null;
  const d = new Date(`${str}T00:00:00.000Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

function resolveNightPricePence(property, nightDate, override) {
  if (override && Number.isInteger(override.priceOverridePence) && override.priceOverridePence > 0) {
    return { pricePence: override.priceOverridePence, source: 'CALENDAR_OVERRIDE' };
  }
  const dow = nightDate.getUTCDay();
  const rules = Array.isArray(property.priceRules) ? property.priceRules : [];
  const matchingRules = rules
    .filter(
      r =>
        r.validFrom <= nightDate &&
        r.validUntil >= nightDate &&
        Array.isArray(r.daysOfWeek) &&
        r.daysOfWeek.includes(dow)
    )
    .sort((a, b) => (b.priority - a.priority) || (a.daysOfWeek.length - b.daysOfWeek.length));
  if (matchingRules.length > 0) {
    return { pricePence: matchingRules[0].pricePence, source: 'SEASONAL_RULE', label: matchingRules[0].label };
  }
  const weekendDays = Array.isArray(property.weekendDays) ? property.weekendDays : [5, 6];
  if (property.weekendPricePence && weekendDays.includes(dow)) {
    return { pricePence: property.weekendPricePence, source: 'WEEKEND' };
  }
  return { pricePence: property.basePricePence, source: 'BASE' };
}

async function handleAvailability(req, res, db, propertyId) {
  if (!UUID_RE.test(String(propertyId || ''))) {
    return sendJson(res, 400, { error: 'Valid property ID required' });
  }

  const urlObj = new URL(req.url, 'http://localhost');

  if (req.method === 'GET') {
    const property = await db.property.findUnique({
      where: { id: propertyId },
      include: { priceRules: { orderBy: [{ priority: 'desc' }, { createdAt: 'desc' }] } },
    });
    if (!property) return sendJson(res, 404, { error: 'Property not found' });

    const now = new Date();
    const monthParam = urlObj.searchParams.get('month');
    const match = /^(\d{4})-(\d{2})$/.exec(monthParam || '');
    const year = match ? Number(match[1]) : now.getUTCFullYear();
    const monthIdx = match ? Number(match[2]) - 1 : now.getUTCMonth();

    const monthStart = new Date(Date.UTC(year, monthIdx, 1));
    const monthEnd = new Date(Date.UTC(year, monthIdx + 1, 1));
    const totalDays = Math.round((monthEnd - monthStart) / MS_PER_DAY);

    const [overrides, bookings] = await Promise.all([
      db.propertyAvailability.findMany({
        where: { propertyId, date: { gte: monthStart, lt: monthEnd } },
      }),
      db.booking.findMany({
        where: {
          propertyId,
          status: { in: ['PENDING', 'CONFIRMED', 'CHECKED_IN'] },
          checkIn: { lt: monthEnd },
          checkOut: { gt: monthStart },
        },
        select: { id: true, bookingCode: true, guestName: true, checkIn: true, checkOut: true, status: true },
      }),
    ]);

    const overrideMap = new Map(overrides.map(o => [o.date.toISOString().slice(0, 10), o]));
    const days = [];

    for (let i = 0; i < totalDays; i += 1) {
      const dateObj = new Date(monthStart.getTime() + i * MS_PER_DAY);
      const iso = dateObj.toISOString().slice(0, 10);
      const ov = overrideMap.get(iso);
      const booking = bookings.find(b => b.checkIn <= dateObj && b.checkOut > dateObj);
      const resolved = resolveNightPricePence(property, dateObj, ov);

      const outsideWindow =
        (property.availableFrom && dateObj < property.availableFrom) ||
        (property.availableUntil && dateObj > property.availableUntil);

      const isBlocked = Boolean(ov && ov.isAvailable === false);
      days.push({
        date: iso,
        dayOfWeek: dateObj.getUTCDay(),
        pricePence: resolved.pricePence,
        priceSource: resolved.source,
        ruleLabel: resolved.label || null,
        isCustomPrice: Boolean(ov && ov.priceOverridePence),
        isBlocked,
        outsideWindow: Boolean(outsideWindow),
        blockReason: ov?.blockReason || null,
        minNightsOverride: ov?.minNightsOverride || null,
        booking: booking
          ? { id: booking.id, bookingCode: booking.bookingCode, guestName: booking.guestName, status: booking.status }
          : null,
        isAvailable: !isBlocked && !booking && !outsideWindow,
      });
    }

    return sendJson(res, 200, {
      month: `${year}-${String(monthIdx + 1).padStart(2, '0')}`,
      property: {
        id: property.id,
        shortTitle: property.shortTitle,
        basePricePence: property.basePricePence,
        weekendPricePence: property.weekendPricePence,
      },
      days,
    });
  }

  const admin = await requireAdmin(req, res, db, 'properties');
  if (!admin) return;

  if (req.method === 'PUT' || req.method === 'POST') {
    const property = await db.property.findUnique({ where: { id: propertyId }, select: { id: true } });
    if (!property) return sendJson(res, 404, { error: 'Property not found' });

    const body = await readJsonBody(req);
    const from = parseDate(body.from);
    const to = parseDate(body.to || body.from);
    if (!from || !to || to < from) {
      return sendJson(res, 400, { error: 'Valid from and to dates required' });
    }
    const dayCount = Math.round((to - from) / MS_PER_DAY) + 1;
    if (dayCount > 366) {
      return sendJson(res, 400, { error: 'Cannot update more than 366 days at once' });
    }

    if (body.clear === true) {
      await db.propertyAvailability.deleteMany({
        where: { propertyId, date: { gte: from, lte: to } },
      });
      return sendJson(res, 200, { ok: true, clearedDays: dayCount });
    }

    const isAvailable = body.isAvailable !== false;
    let priceOverridePence = null;
    if (body.priceOverridePence !== null && body.priceOverridePence !== undefined && body.priceOverridePence !== '') {
      const p = Number(body.priceOverridePence);
      if (!Number.isInteger(p) || p <= 0) {
        return sendJson(res, 400, { error: 'Custom price must be a positive amount' });
      }
      priceOverridePence = p;
    }
    const blockReason = typeof body.blockReason === 'string' ? body.blockReason.trim() || null : null;

    const ops = [];
    for (let i = 0; i < dayCount; i += 1) {
      const date = new Date(from.getTime() + i * MS_PER_DAY);
      ops.push(
        db.propertyAvailability.upsert({
          where: { propertyId_date: { propertyId, date } },
          update: { isAvailable, priceOverridePence, blockReason },
          create: { propertyId, date, isAvailable, priceOverridePence, blockReason },
        })
      );
    }
    await db.$transaction(ops);
    return sendJson(res, 200, { ok: true, updatedDays: dayCount });
  }

  return sendJson(res, 405, { error: 'Method not allowed' });
}

module.exports = { handleAvailability, resolveNightPricePence };
