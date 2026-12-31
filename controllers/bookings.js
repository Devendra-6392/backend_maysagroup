const crypto = require('node:crypto');
const { sendJson, readJsonBody, requireAdmin } = require('../config/http');
const { resolveNightPricePence } = require('./availability');
const { getAuthenticatedGuest } = require('./guestAuth');
const { validatePromoCode } = require('./promoCodes');
const { createAdminNotification } = require('./notifications');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_STATUSES = new Set([
  'PENDING',
  'CONFIRMED',
  'CHECKED_IN',
  'COMPLETED',
  'CANCELLED',
  'REFUNDED',
]);
const VALID_PROVIDERS = new Set(['STRIPE', 'BANK_TRANSFER', 'CASH']);
const VALID_PAYMENT_STATUSES = new Set([
  'PENDING',
  'SUCCEEDED',
  'FAILED',
  'REFUNDED',
  'PARTIALLY_REFUNDED',
]);
const MS_PER_DAY = 1000 * 60 * 60 * 24;
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const bookingInclude = {
  property: {
    select: {
      id: true,
      shortTitle: true,
      title: true,
      slug: true,
      addressLine1: true,
      postcode: true,
      checkInTime: true,
      checkOutTime: true,
      location: { select: { name: true } },
      images: {
        take: 1,
        orderBy: [{ isCover: 'desc' }, { sortOrder: 'asc' }],
        select: { url: true },
      },
    },
  },
  guestUser: { select: { id: true, firstName: true, lastName: true, email: true } },
  promoCode: { select: { id: true, code: true, discountPercent: true, discountPence: true } },
  payments: { orderBy: { createdAt: 'desc' } },
};

function generateBookingCode() {
  const year = new Date().getFullYear();
  const suffix = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `MYP-${year}-${suffix}`;
}

function parseUtcDate(str) {
  if (!str) return null;
  const iso = String(str).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const d = new Date(`${iso}T00:00:00.000Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

async function validateAndPrepareBookingDraft(db, body, options = {}) {
  const { isPublicGuest = false, authGuest = null, includePendingHolds = true } = options;
  const propRef = String(body.propertyId || body.propertySlug || '').trim();
  const guestName = typeof body.guestName === 'string' ? body.guestName.trim() : '';
  const guestEmail = typeof body.guestEmail === 'string' ? body.guestEmail.trim().toLowerCase() : '';
  const guestPhone = typeof body.guestPhone === 'string' ? body.guestPhone.trim() || null : null;

  if (!propRef) {
    return { status: 400, error: 'Valid property is required' };
  }
  if (!guestName || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(guestEmail)) {
    return { status: 400, error: 'Valid guest name and email are required' };
  }

  const checkIn = parseUtcDate(body.checkIn);
  const checkOut = parseUtcDate(body.checkOut);
  if (!checkIn || !checkOut || checkOut <= checkIn) {
    return { status: 400, error: 'Check-out date must be after check-in date' };
  }
  const nights = Math.round((checkOut - checkIn) / MS_PER_DAY);

  const propWhere = UUID_RE.test(propRef) ? { id: propRef } : { slug: propRef };
  const property = await db.property.findUnique({
    where: propWhere,
    include: {
      priceRules: { orderBy: [{ priority: 'desc' }, { createdAt: 'desc' }] },
      availability: { where: { date: { gte: checkIn, lt: checkOut } } },
    },
  });
  if (!property) {
    return { status: 404, error: 'Property not found' };
  }
  if (isPublicGuest && property.status !== 'PUBLISHED') {
    return { status: 404, error: 'Property is not currently available for booking' };
  }

  if (isPublicGuest) {
    if (nights < property.minNights) {
      return { status: 400, error: `Minimum stay for this residence is ${property.minNights} nights` };
    }
    if (nights > property.maxNights) {
      return { status: 400, error: `Maximum stay for this residence is ${property.maxNights} nights` };
    }
  }

  if (property.availableFrom && checkIn < property.availableFrom) {
    return { status: 409, error: 'Property is not yet available on selected check-in date' };
  }
  if (property.availableUntil) {
    const maxCheckOut = new Date(property.availableUntil.getTime() + MS_PER_DAY);
    if (checkOut > maxCheckOut) {
      return { status: 409, error: 'Selected dates exceed property availability end date' };
    }
  }

  const availableDays =
    Array.isArray(property.availableDays) && property.availableDays.length
      ? property.availableDays
      : [0, 1, 2, 3, 4, 5, 6];
  const overrideMap = new Map(
    (property.availability || []).map(a => [a.date.toISOString().slice(0, 10), a])
  );

  let subtotalPence = 0;
  for (let i = 0; i < nights; i += 1) {
    const nightDate = new Date(checkIn.getTime() + i * MS_PER_DAY);
    const iso = nightDate.toISOString().slice(0, 10);
    const dow = nightDate.getUTCDay();
    const ov = overrideMap.get(iso);
    if (ov && ov.isAvailable === false) {
      return { status: 409, error: `Property is blocked on ${iso}` };
    }
    if (!availableDays.includes(dow) && !ov?.isAvailable) {
      return { status: 409, error: `Property is not available on ${DAY_NAMES[dow]}` };
    }
    const resolved = resolveNightPricePence(property, nightDate, ov);
    subtotalPence += resolved.pricePence;
  }

  // Cancel any leftover legacy unpaid Stripe PENDING rows on overlapping dates
  await db.booking.updateMany({
    where: {
      propertyId: property.id,
      status: 'PENDING',
      payments: {
        some: {
          provider: 'STRIPE',
          status: { in: ['PENDING', 'FAILED'] },
        },
        none: {
          status: 'SUCCEEDED',
        },
      },
    },
    data: {
      status: 'CANCELLED',
      cancelledAt: new Date(),
      cancellationReason: 'Superseded unpaid Stripe hold',
    },
  });

  const conflictWhere = includePendingHolds
    ? {
        propertyId: property.id,
        checkIn: { lt: checkOut },
        checkOut: { gt: checkIn },
        OR: [
          { status: { in: ['CONFIRMED', 'CHECKED_IN'] } },
          { status: 'PENDING', payments: { none: { provider: 'STRIPE' } } },
        ],
      }
    : {
        propertyId: property.id,
        status: { in: ['CONFIRMED', 'CHECKED_IN'] },
        checkIn: { lt: checkOut },
        checkOut: { gt: checkIn },
      };

  const conflict = await db.booking.findFirst({
    where: conflictWhere,
    select: { id: true, bookingCode: true },
  });
  if (conflict) {
    return {
      status: 409,
      error: `Property is already booked for these dates (${conflict.bookingCode})`,
    };
  }

  const nightlyRatePence = Math.round(subtotalPence / nights);
  const cleaningFeePence = property.cleaningFeePence || 0;

  let promoId = null;
  let discountPence = isPublicGuest ? 0 : Math.max(0, Number(body.discountPence) || 0);
  if (typeof body.promoCode === 'string' && body.promoCode.trim()) {
    const promoRes = await validatePromoCode(db, body.promoCode, nights, subtotalPence);
    if (!promoRes.valid) {
      return { status: 400, error: promoRes.error };
    }
    promoId = promoRes.promo.id;
    discountPence = promoRes.discountPence;
  }

  let taxPence = 0;
  if (isPublicGuest) {
    const taxSetting = await db.siteSetting.findUnique({ where: { key: 'tax_percent' } });
    const taxPercent = Number.isFinite(Number(taxSetting?.value))
      ? Math.max(0, Number(taxSetting.value))
      : 0;
    const taxableBase = Math.max(0, subtotalPence - discountPence);
    taxPence = Math.round((taxableBase * taxPercent) / 100);
  } else {
    taxPence = Math.max(0, Number(body.taxPence) || 0);
  }

  const totalPence = Math.max(0, subtotalPence + cleaningFeePence - discountPence + taxPence);

  return {
    draft: {
      bookingCode: generateBookingCode(),
      property,
      propertyId: property.id,
      guestUserId: authGuest?.id || null,
      promoCodeId: promoId,
      guestName,
      guestEmail,
      guestPhone,
      checkIn,
      checkOut,
      checkInIso: checkIn.toISOString().slice(0, 10),
      checkOutIso: checkOut.toISOString().slice(0, 10),
      nights,
      adults: Math.max(1, Math.min(property.maxGuests, Number(body.adults) || 1)),
      children: Math.max(0, Number(body.children) || 0),
      infants: Math.max(0, Number(body.infants) || 0),
      nightlyRatePence,
      subtotalPence,
      cleaningFeePence,
      discountPence,
      taxPence,
      totalPence,
      currency: property.currency || 'GBP',
      specialRequests:
        typeof body.specialRequests === 'string' ? body.specialRequests.trim() || null : null,
    },
  };
}

async function prepareAndCreateBooking(db, body, options = {}) {
  const { isPublicGuest = false, authGuest = null } = options;
  const prepared = await validateAndPrepareBookingDraft(db, body, { isPublicGuest, authGuest });
  if (prepared.error) {
    return { status: prepared.status, error: prepared.error };
  }

  const { draft } = prepared;
  const { property } = draft;

  const status = isPublicGuest
    ? property.instantBook
      ? 'CONFIRMED'
      : 'PENDING'
    : VALID_STATUSES.has(String(body.status || '').toUpperCase())
      ? String(body.status).toUpperCase()
      : 'CONFIRMED';

  const requestedProvider = String(body.paymentProvider || '').toUpperCase();
  const provider = VALID_PROVIDERS.has(requestedProvider)
    ? requestedProvider
    : isPublicGuest
      ? 'STRIPE'
      : 'BANK_TRANSFER';
  const paymentStatus = isPublicGuest
    ? 'SUCCEEDED'
    : VALID_PAYMENT_STATUSES.has(String(body.paymentStatus || '').toUpperCase())
      ? String(body.paymentStatus).toUpperCase()
      : 'SUCCEEDED';

  const booking = await db.$transaction(async tx => {
    if (draft.promoCodeId) {
      await tx.promoCode.update({
        where: { id: draft.promoCodeId },
        data: { usedCount: { increment: 1 } },
      });
    }

    return tx.booking.create({
      data: {
        bookingCode: draft.bookingCode,
        propertyId: draft.propertyId,
        guestUserId: draft.guestUserId,
        promoCodeId: draft.promoCodeId,
        guestName: draft.guestName,
        guestEmail: draft.guestEmail,
        guestPhone: draft.guestPhone,
        checkIn: draft.checkIn,
        checkOut: draft.checkOut,
        nights: draft.nights,
        adults: draft.adults,
        children: draft.children,
        infants: draft.infants,
        nightlyRatePence: draft.nightlyRatePence,
        subtotalPence: draft.subtotalPence,
        cleaningFeePence: draft.cleaningFeePence,
        discountPence: draft.discountPence,
        taxPence: draft.taxPence,
        totalPence: draft.totalPence,
        currency: draft.currency,
        status,
        specialRequests: draft.specialRequests,
        payments: {
          create: {
            provider,
            amountPence: draft.totalPence,
            currency: draft.currency,
            status: paymentStatus,
            paidAt: paymentStatus === 'SUCCEEDED' ? new Date() : null,
          },
        },
      },
      include: bookingInclude,
    });
  });

  return { status: 201, booking };
}

async function handleBookings(req, res, db, id) {
  const admin = await requireAdmin(req, res, db, 'bookings');
  if (!admin) return;

  const urlObj = new URL(req.url, 'http://localhost');

  if (req.method === 'GET' && !id) {
    const where = {};
    const status = urlObj.searchParams.get('status');
    if (status && VALID_STATUSES.has(status.toUpperCase())) {
      where.status = status.toUpperCase();
    }
    const bookings = await db.booking.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: bookingInclude,
    });
    return sendJson(res, 200, { bookings });
  }

  if (req.method === 'GET' && id) {
    if (!UUID_RE.test(id)) return sendJson(res, 400, { error: 'Valid booking ID required' });
    const booking = await db.booking.findUnique({ where: { id }, include: bookingInclude });
    return booking
      ? sendJson(res, 200, { booking })
      : sendJson(res, 404, { error: 'Booking not found' });
  }

  if (req.method === 'POST' && !id) {
    const body = await readJsonBody(req);
    const result = await prepareAndCreateBooking(db, body, { isPublicGuest: false });
    if (result.error) return sendJson(res, result.status, { error: result.error });
    return sendJson(res, 201, { booking: result.booking });
  }

  if (!id || !UUID_RE.test(id)) {
    return sendJson(res, 400, { error: 'Valid booking ID required' });
  }

  if (req.method === 'PUT' || req.method === 'PATCH') {
    const body = await readJsonBody(req);
    const data = {};

    if (typeof body.status === 'string') {
      const status = body.status.trim().toUpperCase();
      if (!VALID_STATUSES.has(status)) {
        return sendJson(res, 400, { error: 'Invalid booking status' });
      }
      data.status = status;
      if (status === 'CANCELLED' || status === 'REFUNDED') {
        data.cancelledAt = new Date();
      }
    }
    if (body.cancellationReason !== undefined) {
      data.cancellationReason =
        typeof body.cancellationReason === 'string' ? body.cancellationReason.trim() || null : null;
    }
    if (body.specialRequests !== undefined) {
      data.specialRequests =
        typeof body.specialRequests === 'string' ? body.specialRequests.trim() || null : null;
    }

    try {
      const booking = await db.booking.update({
        where: { id },
        data,
        include: bookingInclude,
      });
      return sendJson(res, 200, { booking });
    } catch (error) {
      if (error.code === 'P2025') return sendJson(res, 404, { error: 'Booking not found' });
      throw error;
    }
  }

  return sendJson(res, 405, { error: 'Method not allowed' });
}

async function handleGuestBookings(req, res, db, tail) {
  const authGuest = await getAuthenticatedGuest(req, db);

  if (req.method === 'POST' && !tail) {
    const body = await readJsonBody(req);
    const result = await prepareAndCreateBooking(db, body, { isPublicGuest: true, authGuest });
    if (result.error) return sendJson(res, result.status, { error: result.error });
    const b = result.booking;
    await createAdminNotification(db, {
      type: 'BOOKING_CREATED',
      title: `New booking ${b.bookingCode}`,
      body: `${b.guestName} booked ${b.property?.shortTitle || 'residence'} (${b.nights} nights · £${(b.totalPence / 100).toFixed(0)})`,
      link: '/admin/bookings',
    }).catch(() => { });
    return sendJson(res, 201, { booking: b });
  }

  if (req.method === 'GET' && !tail) {
    if (!authGuest) {
      return sendJson(res, 401, { error: 'Please sign in to view your trips' });
    }
    const bookings = await db.booking.findMany({
      where: {
        OR: [{ guestUserId: authGuest.id }, { guestEmail: authGuest.email }],
      },
      orderBy: { createdAt: 'desc' },
      include: bookingInclude,
    });
    return sendJson(res, 200, { bookings });
  }

  if (req.method === 'GET' && tail && !tail.includes('/')) {
    const normalized = UUID_RE.test(tail) ? tail : tail.toUpperCase();
    const where = UUID_RE.test(normalized) ? { id: normalized } : { bookingCode: normalized };
    let booking = await db.booking.findUnique({ where, include: bookingInclude });
    if (!booking && !UUID_RE.test(normalized) && normalized.startsWith('LDS-')) {
      booking = await db.booking.findUnique({
        where: { bookingCode: `MYP-${normalized.slice(4)}` },
        include: bookingInclude,
      });
    }
    if (!booking) return sendJson(res, 404, { error: 'Booking not found' });
    return sendJson(res, 200, { booking });
  }

  if (req.method === 'PATCH' && tail && tail.endsWith('/cancel')) {
    if (!authGuest) {
      return sendJson(res, 401, { error: 'Please sign in to cancel a booking' });
    }
    const bookingId = tail.slice(0, -'/cancel'.length);
    if (!UUID_RE.test(bookingId)) {
      return sendJson(res, 400, { error: 'Valid booking ID required' });
    }
    const existing = await db.booking.findUnique({ where: { id: bookingId } });
    if (!existing) return sendJson(res, 404, { error: 'Booking not found' });

    const ownsBooking =
      existing.guestUserId === authGuest.id ||
      existing.guestEmail.toLowerCase() === authGuest.email.toLowerCase();
    if (!ownsBooking) {
      return sendJson(res, 403, { error: 'You do not have permission to cancel this booking' });
    }
    if (!['PENDING', 'CONFIRMED'].includes(existing.status)) {
      return sendJson(res, 400, { error: `Cannot cancel booking with status ${existing.status}` });
    }

    const body = await readJsonBody(req).catch(() => ({}));
    const booking = await db.booking.update({
      where: { id: bookingId },
      data: {
        status: 'CANCELLED',
        cancelledAt: new Date(),
        cancellationReason:
          typeof body.reason === 'string' && body.reason.trim()
            ? body.reason.trim()
            : 'Cancelled by guest on website',
      },
      include: bookingInclude,
    });
    await createAdminNotification(db, {
      type: 'BOOKING_CANCELLED',
      title: `Booking cancelled (${booking.bookingCode})`,
      body: `${booking.guestName} cancelled reservation at ${booking.property?.shortTitle || 'residence'}.`,
      link: '/admin/bookings',
    }).catch(() => { });
    return sendJson(res, 200, { booking });
  }

  return sendJson(res, 405, { error: 'Method not allowed' });
}

module.exports = handleBookings;
module.exports.handleGuestBookings = handleGuestBookings;
module.exports.validateAndPrepareBookingDraft = validateAndPrepareBookingDraft;
module.exports.prepareAndCreateBooking = prepareAndCreateBooking;
module.exports.generateBookingCode = generateBookingCode;
module.exports.parseUtcDate = parseUtcDate;
module.exports.bookingInclude = bookingInclude;
