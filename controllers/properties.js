const { sendJson, readJsonBody, requireAdmin, slugify } = require('../config/http');
const { resolveNightPricePence } = require('./availability');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_STATUSES = new Set(['DRAFT', 'PUBLISHED', 'MAINTENANCE', 'ARCHIVED']);
const VALID_ROOM_TAGS = new Set(['EXTERIOR', 'LIVING_ROOM', 'BEDROOM', 'KITCHEN', 'BATHROOM', 'OTHER']);
const VALID_HOME_SECTIONS = new Set(['popular', 'oxford', 'marylebone']);
const MS_PER_DAY = 1000 * 60 * 60 * 24;

const propertyInclude = {
  category: { select: { id: true, name: true, slug: true, icon: true } },
  location: { select: { id: true, name: true, slug: true, postcodePrefix: true, icon: true, description: true } },
  images: { orderBy: { sortOrder: 'asc' } },
  amenities: {
    include: { amenity: { select: { id: true, name: true, slug: true, group: true, icon: true } } },
  },
  priceRules: { orderBy: [{ priority: 'desc' }, { validFrom: 'asc' }] },
  reviews: { where: { isPublished: true }, select: { rating: true } },
  _count: { select: { bookings: true, reviews: true } },
};

function sanitizeHighlights(raw) {
  if (raw === null) return null;
  if (!Array.isArray(raw)) return undefined;
  const cleaned = raw
    .filter(item => item && typeof item.title === 'string' && item.title.trim())
    .map(item => ({
      icon: typeof item.icon === 'string' && item.icon.trim() ? item.icon.trim() : 'check_circle',
      title: item.title.trim(),
      description: typeof item.description === 'string' ? item.description.trim() : '',
    }));
  return cleaned.length > 0 ? cleaned : null;
}

function sanitizeSleepingArrangements(raw) {
  if (raw === null) return null;
  if (!Array.isArray(raw)) return undefined;
  const cleaned = raw
    .filter(item => item && typeof item.roomName === 'string' && item.roomName.trim())
    .map(item => ({
      roomName: item.roomName.trim(),
      bedDetails: typeof item.bedDetails === 'string' && item.bedDetails.trim() ? item.bedDetails.trim() : '1 bed',
      icon: typeof item.icon === 'string' && item.icon.trim() ? item.icon.trim() : 'king_bed',
    }));
  return cleaned.length > 0 ? cleaned : null;
}

function sanitizeHomeSection(raw) {
  if (raw === null || raw === '') return null;
  const norm = String(raw).trim().toLowerCase();
  return VALID_HOME_SECTIONS.has(norm) ? norm : null;
}

function enrichProperty(property, todayUtc, overrideForToday = null) {
  const { reviews, ...rest } = property;
  const reviewList = Array.isArray(reviews) ? reviews : [];
  const reviewCount = reviewList.length || property._count?.reviews || 0;
  const rating =
    reviewList.length > 0
      ? Number((reviewList.reduce((acc, r) => acc + (r.rating || 0), 0) / reviewList.length).toFixed(2))
      : null;
  const resolved = resolveNightPricePence(property, todayUtc, overrideForToday);
  return {
    ...rest,
    rating,
    reviewCount,
    effectiveNightlyPence: resolved.pricePence,
    effectivePriceSource: resolved.source,
  };
}

function parseOptionalNumber(val) {
  if (val === null || val === undefined || val === '') return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : NaN;
}

function parseOptionalDate(val) {
  if (val === null || val === undefined || val === '') return null;
  const d = new Date(String(val).slice(0, 10) + 'T00:00:00.000Z');
  return Number.isNaN(d.getTime()) ? 'INVALID' : d;
}

function sanitizeDayList(arr, fallback) {
  if (!Array.isArray(arr)) return fallback;
  const valid = [...new Set(arr.map(Number).filter(n => Number.isInteger(n) && n >= 0 && n <= 6))];
  return valid.sort((a, b) => a - b);
}

function sanitizePriceRules(rawRules) {
  if (!Array.isArray(rawRules)) return { rules: [], error: null };
  const rules = [];
  for (let i = 0; i < rawRules.length; i += 1) {
    const r = rawRules[i] || {};
    const pricePence = Number(r.pricePence);
    if (!Number.isInteger(pricePence) || pricePence <= 0) {
      return { rules: [], error: `Price rule #${i + 1}: valid nightly price is required` };
    }
    const validFrom = parseOptionalDate(r.validFrom);
    const validUntil = parseOptionalDate(r.validUntil);
    if (!validFrom || validFrom === 'INVALID' || !validUntil || validUntil === 'INVALID') {
      return { rules: [], error: `Price rule #${i + 1}: valid start and end dates are required` };
    }
    if (validUntil < validFrom) {
      return { rules: [], error: `Price rule #${i + 1}: end date must be on or after start date` };
    }
    const daysOfWeek = sanitizeDayList(r.daysOfWeek, []);
    if (daysOfWeek.length === 0) {
      return { rules: [], error: `Price rule #${i + 1}: select at least one day of the week` };
    }
    rules.push({
      label: typeof r.label === 'string' ? r.label.trim() || null : null,
      pricePence,
      validFrom,
      validUntil,
      daysOfWeek,
      priority: Number.isFinite(Number(r.priority)) ? Number(r.priority) : i,
    });
  }
  return { rules, error: null };
}

function sanitizeImages(images) {
  if (!Array.isArray(images)) return [];
  return images
    .filter(img => img && typeof img.url === 'string' && img.url.trim())
    .map((img, idx) => ({
      url: img.url.trim(),
      caption: typeof img.caption === 'string' ? img.caption.trim() || null : null,
      roomTag: VALID_ROOM_TAGS.has(String(img.roomTag || '').toUpperCase())
        ? String(img.roomTag).toUpperCase()
        : 'OTHER',
      isCover: Boolean(img.isCover),
      sortOrder: Number.isFinite(Number(img.sortOrder)) ? Number(img.sortOrder) : idx,
    }));
}

function sanitizeDescription(desc) {
  if (Array.isArray(desc)) {
    return desc.map(s => String(s).trim()).filter(Boolean);
  }
  if (typeof desc === 'string') {
    return desc.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  }
  return [];
}

async function handleProperties(req, res, db, idOrSlug) {
  const urlObj = new URL(req.url, 'http://localhost');

  if (req.method === 'GET' && !idOrSlug) {
    const where = {};
    const status = urlObj.searchParams.get('status');
    const locationId = urlObj.searchParams.get('locationId');
    const locationSlug = urlObj.searchParams.get('locationSlug');
    const categoryId = urlObj.searchParams.get('categoryId');
    const featured = urlObj.searchParams.get('featured') === 'true';
    const activeOnly = urlObj.searchParams.get('activeOnly') === 'true';
    if (status && VALID_STATUSES.has(status.toUpperCase())) where.status = status.toUpperCase();
    if (locationId && UUID_RE.test(locationId)) where.locationId = locationId;
    if (locationSlug) where.location = { slug: slugify(locationSlug) };
    if (categoryId && UUID_RE.test(categoryId)) where.categoryId = categoryId;
    if (featured) where.isFeatured = true;

    const todayUtc = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`);
    if (activeOnly) {
      where.status = 'PUBLISHED';
      where.AND = [
        { OR: [{ availableFrom: null }, { availableFrom: { lte: todayUtc } }] },
        { OR: [{ availableUntil: null }, { availableUntil: { gte: todayUtc } }] },
      ];
    }

    const [properties, todayOverrides] = await Promise.all([
      db.property.findMany({
        where,
        orderBy: [{ displayOrder: 'asc' }, { createdAt: 'desc' }],
        include: propertyInclude,
      }),
      db.propertyAvailability.findMany({
        where: { date: todayUtc },
      }),
    ]);
    const overrideMap = new Map(todayOverrides.map(o => [o.propertyId, o]));
    return sendJson(res, 200, {
      properties: properties.map(p => enrichProperty(p, todayUtc, overrideMap.get(p.id) || null)),
    });
  }

  if (req.method === 'GET' && idOrSlug) {
    const where = UUID_RE.test(idOrSlug) ? { id: idOrSlug } : { slug: idOrSlug };
    const property = await db.property.findUnique({ where, include: propertyInclude });
    if (!property) return sendJson(res, 404, { error: 'Property not found' });
    const todayUtc = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`);
    if (urlObj.searchParams.get('activeOnly') === 'true') {
      if (
        property.status !== 'PUBLISHED' ||
        (property.availableFrom && property.availableFrom > todayUtc) ||
        (property.availableUntil && property.availableUntil < todayUtc)
      ) {
        return sendJson(res, 404, { error: 'Property is no longer available' });
      }
    }
    const todayOverride = await db.propertyAvailability.findUnique({
      where: { propertyId_date: { propertyId: property.id, date: todayUtc } },
    });
    return sendJson(res, 200, {
      property: enrichProperty(property, todayUtc, todayOverride),
    });
  }

  const admin = await requireAdmin(req, res, db, 'properties');
  if (!admin) return;

  if (req.method === 'POST' && !idOrSlug) {
    const body = await readJsonBody(req, 262144);
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    const shortTitle = typeof body.shortTitle === 'string' ? body.shortTitle.trim() : title;
    const slug = slugify(body.slug || shortTitle || title);
    const addressLine1 = typeof body.addressLine1 === 'string' ? body.addressLine1.trim() : '';
    const postcode = typeof body.postcode === 'string' ? body.postcode.trim().toUpperCase() : '';
    const categoryId = body.categoryId;
    const locationId = body.locationId;

    if (!title || !slug || !addressLine1 || !postcode) {
      return sendJson(res, 400, { error: 'Title, slug, address, and postcode are required' });
    }
    if (!UUID_RE.test(String(categoryId || '')) || !UUID_RE.test(String(locationId || ''))) {
      return sendJson(res, 400, { error: 'Valid category and location are required' });
    }

    const { rules: priceRules, error: rulesError } = sanitizePriceRules(body.priceRules);
    if (rulesError) {
      return sendJson(res, 400, { error: rulesError });
    }

    const basePricePence = Number(body.basePricePence);
    if (!Number.isInteger(basePricePence) || basePricePence <= 0) {
      return sendJson(res, 400, { error: 'Valid base nightly price is required' });
    }
    const weekendPricePence = parseOptionalNumber(body.weekendPricePence);
    if (Number.isNaN(weekendPricePence) || (weekendPricePence !== null && (!Number.isInteger(weekendPricePence) || weekendPricePence <= 0))) {
      return sendJson(res, 400, { error: 'Weekend price must be a positive amount' });
    }

    const availableFrom = parseOptionalDate(body.availableFrom);
    const availableUntil = parseOptionalDate(body.availableUntil);
    if (availableFrom === 'INVALID' || availableUntil === 'INVALID') {
      return sendJson(res, 400, { error: 'Invalid availability date' });
    }
    if (availableFrom && availableUntil && availableUntil < availableFrom) {
      return sendJson(res, 400, { error: 'Available Until date must be on or after Available From date' });
    }

    const latitude = parseOptionalNumber(body.latitude);
    const longitude = parseOptionalNumber(body.longitude);
    if (Number.isNaN(latitude) || Number.isNaN(longitude)) {
      return sendJson(res, 400, { error: 'Invalid latitude or longitude' });
    }

    const status = VALID_STATUSES.has(String(body.status || '').toUpperCase())
      ? String(body.status).toUpperCase()
      : 'DRAFT';

    const amenityIds = Array.isArray(body.amenityIds)
      ? body.amenityIds.filter(aid => UUID_RE.test(String(aid)))
      : [];
    const images = sanitizeImages(body.images);

    try {
      const property = await db.property.create({
        data: {
          slug,
          title,
          shortTitle,
          summary: typeof body.summary === 'string' ? body.summary.trim() || null : null,
          description: sanitizeDescription(body.description),
          badge: typeof body.badge === 'string' ? body.badge.trim() || null : null,
          addressLine1,
          addressLine2: typeof body.addressLine2 === 'string' ? body.addressLine2.trim() || null : null,
          postcode,
          latitude,
          longitude,
          maxGuests: Math.max(1, Number(body.maxGuests) || 2),
          bedrooms: Math.max(0, Number(body.bedrooms) || 1),
          beds: Math.max(1, Number(body.beds) || 1),
          baths: Number(body.baths) > 0 ? Number(body.baths) : 1,
          areaSqm: parseOptionalNumber(body.areaSqm),
          basePricePence,
          weekendPricePence,
          weekendDays: sanitizeDayList(body.weekendDays, [5, 6]),
          availableDays: sanitizeDayList(body.availableDays, [0, 1, 2, 3, 4, 5, 6]),
          cleaningFeePence: Math.max(0, Number(body.cleaningFeePence) || 0),
          securityDepositPence: Math.max(0, Number(body.securityDepositPence) || 0),
          currency: 'GBP',
          minNights: Math.max(1, Number(body.minNights) || 1),
          maxNights: Math.max(1, Number(body.maxNights) || 90),
          checkInTime: typeof body.checkInTime === 'string' && body.checkInTime.trim() ? body.checkInTime.trim() : '15:00',
          checkOutTime: typeof body.checkOutTime === 'string' && body.checkOutTime.trim() ? body.checkOutTime.trim() : '11:00',
          availableFrom,
          availableUntil,
          instantBook: body.instantBook !== false,
          freeCancellation: body.freeCancellation !== false,
          status,
          isFeatured: Boolean(body.isFeatured),
          homeSection: sanitizeHomeSection(body.homeSection),
          defaultNights: Math.max(1, Number(body.defaultNights) || 4),
          highlights: sanitizeHighlights(body.highlights) ?? undefined,
          sleepingArrangements: sanitizeSleepingArrangements(body.sleepingArrangements) ?? undefined,
          houseRules: sanitizeDescription(body.houseRules),
          displayOrder: Number.isFinite(Number(body.displayOrder)) ? Number(body.displayOrder) : 0,
          categoryId,
          locationId,
          images: images.length ? { create: images } : undefined,
          priceRules: priceRules.length ? { create: priceRules } : undefined,
          amenities: amenityIds.length
            ? { create: amenityIds.map(amenityId => ({ amenityId })) }
            : undefined,
        },
        include: propertyInclude,
      });
      return sendJson(res, 201, { property });
    } catch (error) {
      if (error.code === 'P2002') {
        return sendJson(res, 409, { error: 'A property with this slug already exists' });
      }
      if (error.code === 'P2003') {
        return sendJson(res, 400, { error: 'Invalid category, location, or amenity reference' });
      }
      throw error;
    }
  }

  if (!idOrSlug || !UUID_RE.test(idOrSlug)) {
    return sendJson(res, 400, { error: 'Valid property ID required' });
  }

  if (req.method === 'PUT' || req.method === 'PATCH') {
    const body = await readJsonBody(req, 262144);
    const data = {};

    if (typeof body.title === 'string' && body.title.trim()) data.title = body.title.trim();
    if (typeof body.shortTitle === 'string' && body.shortTitle.trim()) data.shortTitle = body.shortTitle.trim();
    if (typeof body.slug === 'string') {
      const normalized = slugify(body.slug);
      if (!normalized) return sendJson(res, 400, { error: 'Invalid slug' });
      data.slug = normalized;
    }
    if (body.summary !== undefined) data.summary = typeof body.summary === 'string' ? body.summary.trim() || null : null;
    if (body.description !== undefined) data.description = sanitizeDescription(body.description);
    if (body.badge !== undefined) data.badge = typeof body.badge === 'string' ? body.badge.trim() || null : null;
    if (typeof body.addressLine1 === 'string' && body.addressLine1.trim()) data.addressLine1 = body.addressLine1.trim();
    if (body.addressLine2 !== undefined) data.addressLine2 = typeof body.addressLine2 === 'string' ? body.addressLine2.trim() || null : null;
    if (typeof body.postcode === 'string' && body.postcode.trim()) data.postcode = body.postcode.trim().toUpperCase();
    if (body.latitude !== undefined) {
      const latitude = parseOptionalNumber(body.latitude);
      if (Number.isNaN(latitude)) return sendJson(res, 400, { error: 'Invalid latitude' });
      data.latitude = latitude;
    }
    if (body.longitude !== undefined) {
      const longitude = parseOptionalNumber(body.longitude);
      if (Number.isNaN(longitude)) return sendJson(res, 400, { error: 'Invalid longitude' });
      data.longitude = longitude;
    }
    if (body.maxGuests !== undefined) data.maxGuests = Math.max(1, Number(body.maxGuests) || 1);
    if (body.bedrooms !== undefined) data.bedrooms = Math.max(0, Number(body.bedrooms) || 0);
    if (body.beds !== undefined) data.beds = Math.max(1, Number(body.beds) || 1);
    if (body.baths !== undefined && Number(body.baths) > 0) data.baths = Number(body.baths);
    if (body.areaSqm !== undefined) {
      const area = parseOptionalNumber(body.areaSqm);
      if (Number.isNaN(area)) return sendJson(res, 400, { error: 'Invalid area' });
      data.areaSqm = area;
    }
    if (body.basePricePence !== undefined) {
      const base = Number(body.basePricePence);
      if (!Number.isInteger(base) || base <= 0) return sendJson(res, 400, { error: 'Invalid nightly price' });
      data.basePricePence = base;
    }
    if (body.weekendPricePence !== undefined) {
      const wknd = parseOptionalNumber(body.weekendPricePence);
      if (Number.isNaN(wknd) || (wknd !== null && (!Number.isInteger(wknd) || wknd <= 0))) {
        return sendJson(res, 400, { error: 'Invalid weekend price' });
      }
      data.weekendPricePence = wknd;
    }
    if (Array.isArray(body.weekendDays)) {
      data.weekendDays = sanitizeDayList(body.weekendDays, [5, 6]);
    }
    if (Array.isArray(body.availableDays)) {
      data.availableDays = sanitizeDayList(body.availableDays, [0, 1, 2, 3, 4, 5, 6]);
    }
    if (body.availableFrom !== undefined) {
      const af = parseOptionalDate(body.availableFrom);
      if (af === 'INVALID') return sendJson(res, 400, { error: 'Invalid availableFrom date' });
      data.availableFrom = af;
    }
    if (body.availableUntil !== undefined) {
      const au = parseOptionalDate(body.availableUntil);
      if (au === 'INVALID') return sendJson(res, 400, { error: 'Invalid availableUntil date' });
      data.availableUntil = au;
    }
    if (data.availableFrom && data.availableUntil && data.availableUntil < data.availableFrom) {
      return sendJson(res, 400, { error: 'Available Until date must be on or after Available From date' });
    }
    if (body.cleaningFeePence !== undefined) data.cleaningFeePence = Math.max(0, Number(body.cleaningFeePence) || 0);
    if (body.securityDepositPence !== undefined) data.securityDepositPence = Math.max(0, Number(body.securityDepositPence) || 0);
    if (body.minNights !== undefined) data.minNights = Math.max(1, Number(body.minNights) || 1);
    if (body.maxNights !== undefined) data.maxNights = Math.max(1, Number(body.maxNights) || 90);
    if (typeof body.checkInTime === 'string' && body.checkInTime.trim()) data.checkInTime = body.checkInTime.trim();
    if (typeof body.checkOutTime === 'string' && body.checkOutTime.trim()) data.checkOutTime = body.checkOutTime.trim();
    if (typeof body.instantBook === 'boolean') data.instantBook = body.instantBook;
    if (typeof body.freeCancellation === 'boolean') data.freeCancellation = body.freeCancellation;
    if (typeof body.isFeatured === 'boolean') data.isFeatured = body.isFeatured;
    if (body.homeSection !== undefined) data.homeSection = sanitizeHomeSection(body.homeSection);
    if (body.defaultNights !== undefined) data.defaultNights = Math.max(1, Number(body.defaultNights) || 4);
    if (body.highlights !== undefined) {
      const cleaned = sanitizeHighlights(body.highlights);
      if (cleaned !== undefined) data.highlights = cleaned;
    }
    if (body.sleepingArrangements !== undefined) {
      const cleaned = sanitizeSleepingArrangements(body.sleepingArrangements);
      if (cleaned !== undefined) data.sleepingArrangements = cleaned;
    }
    if (body.houseRules !== undefined) data.houseRules = sanitizeDescription(body.houseRules);
    if (body.displayOrder !== undefined && Number.isFinite(Number(body.displayOrder))) data.displayOrder = Number(body.displayOrder);
    if (typeof body.status === 'string') {
      const status = body.status.trim().toUpperCase();
      if (!VALID_STATUSES.has(status)) return sendJson(res, 400, { error: 'Invalid property status' });
      data.status = status;
    }
    if (body.categoryId && UUID_RE.test(String(body.categoryId))) data.categoryId = body.categoryId;
    if (body.locationId && UUID_RE.test(String(body.locationId))) data.locationId = body.locationId;

    if (Array.isArray(body.amenityIds)) {
      const amenityIds = body.amenityIds.filter(aid => UUID_RE.test(String(aid)));
      data.amenities = {
        deleteMany: {},
        create: amenityIds.map(amenityId => ({ amenityId })),
      };
    }

    if (Array.isArray(body.priceRules)) {
      const { rules: priceRules, error: rulesError } = sanitizePriceRules(body.priceRules);
      if (rulesError) return sendJson(res, 400, { error: rulesError });
      data.priceRules = {
        deleteMany: {},
        create: priceRules,
      };
    }

    if (Array.isArray(body.images)) {
      const images = sanitizeImages(body.images);
      data.images = {
        deleteMany: {},
        create: images,
      };
    }

    try {
      const property = await db.property.update({
        where: { id: idOrSlug },
        data,
        include: propertyInclude,
      });
      return sendJson(res, 200, { property });
    } catch (error) {
      if (error.code === 'P2025') return sendJson(res, 404, { error: 'Property not found' });
      if (error.code === 'P2002') return sendJson(res, 409, { error: 'Property slug already exists' });
      throw error;
    }
  }

  if (req.method === 'DELETE') {
    try {
      await db.property.delete({ where: { id: idOrSlug } });
      return sendJson(res, 200, { ok: true });
    } catch (error) {
      if (error.code === 'P2025') return sendJson(res, 404, { error: 'Property not found' });
      if (error.code === 'P2003') {
        return sendJson(res, 409, { error: 'Cannot delete property with existing bookings; archive it instead' });
      }
      throw error;
    }
  }

  return sendJson(res, 405, { error: 'Method not allowed' });
}

async function handlePropertyQuote(req, res, db, idOrSlug) {
  if (req.method !== 'GET') {
    return sendJson(res, 405, { error: 'Method not allowed' });
  }
  const urlObj = new URL(req.url, 'http://localhost');
  const checkInRaw = urlObj.searchParams.get('checkIn');
  const checkOutRaw = urlObj.searchParams.get('checkOut');
  const checkIn = parseOptionalDate(checkInRaw);
  const checkOut = parseOptionalDate(checkOutRaw);
  if (!checkIn || checkIn === 'INVALID' || !checkOut || checkOut === 'INVALID' || checkOut <= checkIn) {
    return sendJson(res, 400, { error: 'Valid checkIn and checkOut dates are required' });
  }

  const where = UUID_RE.test(idOrSlug) ? { id: idOrSlug } : { slug: idOrSlug };
  const property = await db.property.findUnique({
    where,
    include: { priceRules: { orderBy: [{ priority: 'desc' }, { validFrom: 'asc' }] } },
  });
  if (!property || property.status !== 'PUBLISHED') {
    return sendJson(res, 404, { error: 'Property not found or unavailable' });
  }

  const nights = Math.round((checkOut - checkIn) / MS_PER_DAY);
  if (nights > 90) {
    return sendJson(res, 400, { error: 'Maximum quote range is 90 nights' });
  }

  const [overrides, taxSetting] = await Promise.all([
    db.propertyAvailability.findMany({
      where: {
        propertyId: property.id,
        date: { gte: checkIn, lt: checkOut },
      },
    }),
    db.siteSetting.findUnique({ where: { key: 'tax_percent' } }),
  ]);

  const overrideMap = new Map(overrides.map(o => [o.date.toISOString().slice(0, 10), o]));
  const availableDays = Array.isArray(property.availableDays) ? property.availableDays : [0, 1, 2, 3, 4, 5, 6];
  let available = true;
  let reason = null;

  if (nights < property.minNights) {
    available = false;
    reason = `Minimum stay is ${property.minNights} nights`;
  } else if (nights > property.maxNights) {
    available = false;
    reason = `Maximum stay is ${property.maxNights} nights`;
  }

  const breakdown = [];
  let subtotalPence = 0;

  for (let i = 0; i < nights; i += 1) {
    const nightDate = new Date(checkIn.getTime() + i * MS_PER_DAY);
    const iso = nightDate.toISOString().slice(0, 10);
    const dow = nightDate.getUTCDay();
    const ov = overrideMap.get(iso);

    if (property.availableFrom && nightDate < property.availableFrom) {
      available = false;
      reason = reason || `Not available before ${property.availableFrom.toISOString().slice(0, 10)}`;
    }
    if (property.availableUntil && nightDate > property.availableUntil) {
      available = false;
      reason = reason || `Not available after ${property.availableUntil.toISOString().slice(0, 10)}`;
    }
    if (!availableDays.includes(dow) && !ov?.isAvailable) {
      available = false;
      reason = reason || `Unavailable on ${iso}`;
    }
    if (ov && ov.isAvailable === false) {
      available = false;
      reason = reason || ov.blockReason || `Dates unavailable (${iso})`;
    }

    const resolved = resolveNightPricePence(property, nightDate, ov);
    subtotalPence += resolved.pricePence;
    breakdown.push({
      date: iso,
      pricePence: resolved.pricePence,
      source: resolved.source,
      isAvailable: ov ? ov.isAvailable : availableDays.includes(dow),
    });
  }

  const taxPercent = Number.isFinite(Number(taxSetting?.value)) ? Math.max(0, Number(taxSetting.value)) : 0;
  const cleaningFeePence = property.cleaningFeePence || 0;
  const taxesPence = Math.round((subtotalPence * taxPercent) / 100);
  const totalPence = subtotalPence + cleaningFeePence + taxesPence;

  return sendJson(res, 200, {
    available,
    reason,
    nights,
    averageNightlyPence: Math.round(subtotalPence / nights),
    subtotalPence,
    cleaningFeePence,
    taxPercent,
    taxesPence,
    totalPence,
    breakdown,
  });
}

module.exports = handleProperties;
module.exports.handlePropertyQuote = handlePropertyQuote;
