const { sendJson, requireAdmin } = require('../config/http');

const ACTIVE_STATUSES = new Set(['CONFIRMED', 'CHECKED_IN', 'COMPLETED']);
const CANCELLED_STATUSES = new Set(['CANCELLED', 'REFUNDED']);
const MS_PER_DAY = 1000 * 60 * 60 * 24;

function parseDateParam(str) {
  if (!str || !/^\d{4}-\d{2}-\d{2}$/.test(str)) return null;
  const d = new Date(`${str}T00:00:00.000Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

function overlapNights(checkIn, checkOut, rangeStart, rangeEnd) {
  const start = checkIn > rangeStart ? checkIn : rangeStart;
  const end = checkOut < rangeEnd ? checkOut : rangeEnd;
  if (end <= start) return 0;
  return Math.round((end - start) / MS_PER_DAY);
}

async function handleReports(req, res, db) {
  if (req.method !== 'GET') {
    return sendJson(res, 405, { error: 'Method not allowed' });
  }

  const admin = await requireAdmin(req, res, db, 'reports');
  if (!admin) return;

  const urlObj = new URL(req.url, 'http://localhost');
  const fromParam = parseDateParam(urlObj.searchParams.get('from'));
  const toParam = parseDateParam(urlObj.searchParams.get('to'));

  const bookingWhere = {};
  if (fromParam || toParam) {
    bookingWhere.checkIn = {};
    if (fromParam) bookingWhere.checkIn.gte = fromParam;
    if (toParam) {
      const toEnd = new Date(toParam.getTime() + MS_PER_DAY);
      bookingWhere.checkIn.lt = toEnd;
    }
  }

  const [bookings, properties, locations] = await Promise.all([
    db.booking.findMany({
      where: bookingWhere,
      orderBy: { checkIn: 'asc' },
      include: {
        property: {
          select: {
            id: true,
            shortTitle: true,
            postcode: true,
            locationId: true,
            location: { select: { id: true, name: true } },
          },
        },
        payments: true,
        promoCode: { select: { id: true, code: true } },
      },
    }),
    db.property.findMany({
      select: {
        id: true,
        shortTitle: true,
        postcode: true,
        status: true,
        basePricePence: true,
        location: { select: { id: true, name: true } },
      },
      orderBy: { shortTitle: 'asc' },
    }),
    db.location.findMany({
      select: { id: true, name: true, isActive: true },
      orderBy: { displayOrder: 'asc' },
    }),
  ]);

  // Determine effective period window for Occupancy & RevPAR
  const publishedCount = properties.filter(p => p.status === 'PUBLISHED').length;
  let rangeStart = fromParam;
  let rangeEnd = toParam ? new Date(toParam.getTime() + MS_PER_DAY) : null;

  if (!rangeStart || !rangeEnd) {
    if (bookings.length > 0) {
      const minIn = bookings.reduce((m, b) => (b.checkIn < m ? b.checkIn : m), bookings[0].checkIn);
      const maxOut = bookings.reduce((m, b) => (b.checkOut > m ? b.checkOut : m), bookings[0].checkOut);
      rangeStart = rangeStart || minIn;
      rangeEnd = rangeEnd || maxOut;
    } else {
      const now = new Date();
      rangeStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
      rangeEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    }
  }

  const periodDays = Math.max(1, Math.round((rangeEnd - rangeStart) / MS_PER_DAY));
  const totalAvailableRoomNights = publishedCount * periodDays;

  let confirmedCount = 0;
  let pendingCount = 0;
  let cancelledCount = 0;

  let confirmedRevenuePence = 0;
  let accommodationRevenuePence = 0;
  let cleaningFeePence = 0;
  let discountPence = 0;
  let taxPence = 0;
  let pendingRevenuePence = 0;
  let cancelledRevenuePence = 0;

  let bookedNights = 0;
  let occupiedRoomNightsInWindow = 0;
  let totalGuests = 0;

  let grossCollectedPence = 0;
  let refundedPence = 0;

  const byStatusMap = new Map();
  const byMonthMap = new Map();
  const byPropertyMap = new Map(
    properties.map(p => [
      p.id,
      {
        propertyId: p.id,
        shortTitle: p.shortTitle,
        postcode: p.postcode,
        locationName: p.location?.name || 'London',
        status: p.status,
        bookingsCount: 0,
        cancelledCount: 0,
        nights: 0,
        revenuePence: 0,
        accommodationPence: 0,
      },
    ])
  );
  const byLocationMap = new Map(
    locations.map(l => [
      l.id,
      {
        locationId: l.id,
        name: l.name,
        propertiesCount: 0,
        bookingsCount: 0,
        nights: 0,
        revenuePence: 0,
      },
    ])
  );

  for (const p of properties) {
    if (p.location?.id && byLocationMap.has(p.location.id)) {
      byLocationMap.get(p.location.id).propertiesCount += 1;
    }
  }

  const byPromoMap = new Map();

  for (const b of bookings) {
    // Status bucket
    if (!byStatusMap.has(b.status)) {
      byStatusMap.set(b.status, { status: b.status, count: 0, totalPence: 0, nights: 0 });
    }
    const stBucket = byStatusMap.get(b.status);
    stBucket.count += 1;
    stBucket.totalPence += b.totalPence;
    stBucket.nights += b.nights;

    // Payments reconciliation
    for (const pay of b.payments || []) {
      if (
        pay.status === 'SUCCEEDED' ||
        pay.status === 'PARTIALLY_REFUNDED' ||
        pay.status === 'REFUNDED'
      ) {
        grossCollectedPence += pay.amountPence || 0;
      }
      if (pay.refundedAmountPence > 0) {
        refundedPence += pay.refundedAmountPence;
      } else if (pay.status === 'REFUNDED') {
        refundedPence += pay.amountPence || 0;
      }
    }

    const monthKey = b.checkIn.toISOString().slice(0, 7);
    if (!byMonthMap.has(monthKey)) {
      byMonthMap.set(monthKey, {
        month: monthKey,
        bookingsCount: 0,
        cancelledCount: 0,
        nights: 0,
        revenuePence: 0,
      });
    }
    const mRow = byMonthMap.get(monthKey);

    if (ACTIVE_STATUSES.has(b.status)) {
      confirmedCount += 1;
      confirmedRevenuePence += b.totalPence;
      const netAccom = Math.max(0, b.subtotalPence - b.discountPence);
      accommodationRevenuePence += netAccom;
      cleaningFeePence += b.cleaningFeePence;
      discountPence += b.discountPence;
      taxPence += b.taxPence;
      bookedNights += b.nights;
      totalGuests += (b.adults || 0) + (b.children || 0);
      occupiedRoomNightsInWindow += overlapNights(b.checkIn, b.checkOut, rangeStart, rangeEnd);

      mRow.bookingsCount += 1;
      mRow.nights += b.nights;
      mRow.revenuePence += b.totalPence;

      const pRow = byPropertyMap.get(b.propertyId);
      if (pRow) {
        pRow.bookingsCount += 1;
        pRow.nights += b.nights;
        pRow.revenuePence += b.totalPence;
        pRow.accommodationPence += netAccom;
      }

      const locId = b.property?.locationId;
      if (locId && byLocationMap.has(locId)) {
        const lRow = byLocationMap.get(locId);
        lRow.bookingsCount += 1;
        lRow.nights += b.nights;
        lRow.revenuePence += b.totalPence;
      }

      if (b.promoCode?.code) {
        if (!byPromoMap.has(b.promoCode.code)) {
          byPromoMap.set(b.promoCode.code, { code: b.promoCode.code, uses: 0, discountPence: 0 });
        }
        const pr = byPromoMap.get(b.promoCode.code);
        pr.uses += 1;
        pr.discountPence += b.discountPence;
      }
    } else if (b.status === 'PENDING') {
      pendingCount += 1;
      pendingRevenuePence += b.totalPence;
    } else if (CANCELLED_STATUSES.has(b.status)) {
      cancelledCount += 1;
      cancelledRevenuePence += b.totalPence;
      mRow.cancelledCount += 1;
      const pRow = byPropertyMap.get(b.propertyId);
      if (pRow) pRow.cancelledCount += 1;
    }
  }

  const netCollectedPence = Math.max(0, grossCollectedPence - refundedPence);
  const adrPence = bookedNights > 0 ? Math.round(accommodationRevenuePence / bookedNights) : 0;
  const avgBookingValuePence = confirmedCount > 0 ? Math.round(confirmedRevenuePence / confirmedCount) : 0;
  const avgStayNights = confirmedCount > 0 ? Number((bookedNights / confirmedCount).toFixed(1)) : 0;
  const occupancyPercent =
    totalAvailableRoomNights > 0
      ? Math.min(100, Number(((occupiedRoomNightsInWindow / totalAvailableRoomNights) * 100).toFixed(1)))
      : 0;
  const revParPence =
    totalAvailableRoomNights > 0 ? Math.round(accommodationRevenuePence / totalAvailableRoomNights) : 0;
  const cancellationRatePercent =
    bookings.length > 0 ? Number(((cancelledCount / bookings.length) * 100).toFixed(1)) : 0;

  const byProperty = Array.from(byPropertyMap.values())
    .map(p => ({
      ...p,
      adrPence: p.nights > 0 ? Math.round(p.accommodationPence / p.nights) : 0,
      revenueSharePercent:
        confirmedRevenuePence > 0
          ? Number(((p.revenuePence / confirmedRevenuePence) * 100).toFixed(1))
          : 0,
    }))
    .sort((a, b) => b.revenuePence - a.revenuePence);

  const byLocation = Array.from(byLocationMap.values()).sort(
    (a, b) => b.revenuePence - a.revenuePence
  );
  const byMonth = Array.from(byMonthMap.values()).sort((a, b) => a.month.localeCompare(b.month));
  const byStatus = Array.from(byStatusMap.values());
  const byPromo = Array.from(byPromoMap.values()).sort((a, b) => b.uses - a.uses);

  return sendJson(res, 200, {
    period: {
      from: rangeStart.toISOString().slice(0, 10),
      to: new Date(rangeEnd.getTime() - MS_PER_DAY).toISOString().slice(0, 10),
      days: periodDays,
      publishedProperties: publishedCount,
      totalAvailableRoomNights,
      occupiedRoomNightsInWindow,
    },
    summary: {
      totalBookings: bookings.length,
      confirmedCount,
      pendingCount,
      cancelledCount,
      confirmedRevenuePence,
      accommodationRevenuePence,
      cleaningFeePence,
      discountPence,
      taxPence,
      pendingRevenuePence,
      cancelledRevenuePence,
      grossCollectedPence,
      refundedPence,
      netCollectedPence,
      bookedNights,
      totalGuests,
      adrPence,
      avgBookingValuePence,
      avgStayNights,
      occupancyPercent,
      revParPence,
      cancellationRatePercent,
    },
    byStatus,
    byMonth,
    byProperty,
    byLocation,
    byPromo,
  });
}

module.exports = handleReports;
