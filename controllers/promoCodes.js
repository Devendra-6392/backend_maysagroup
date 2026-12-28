const { sendJson, readJsonBody, requireAdmin } = require('../config/http');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseOptionalInt(val) {
  if (val === null || val === undefined || val === '') return null;
  const num = Number(val);
  return Number.isInteger(num) ? num : NaN;
}

function parseOptionalDate(val) {
  if (val === null || val === undefined || val === '') return null;
  const d = new Date(val);
  return Number.isNaN(d.getTime()) ? 'INVALID' : d;
}

async function handlePromoCodes(req, res, db, id) {
  const admin = await requireAdmin(req, res, db, 'promo-codes');
  if (!admin) return;

  if (req.method === 'GET' && !id) {
    const promoCodes = await db.promoCode.findMany({
      orderBy: { createdAt: 'desc' },
      include: { _count: { select: { bookings: true } } },
    });
    return sendJson(res, 200, { promoCodes });
  }

  if (req.method === 'POST' && !id) {
    const body = await readJsonBody(req);
    const code = typeof body.code === 'string' ? body.code.trim().toUpperCase().replace(/\s+/g, '') : '';
    if (!code || code.length < 3 || code.length > 32) {
      return sendJson(res, 400, { error: 'Promo code must be 3 to 32 characters' });
    }

    const discountPercent = parseOptionalInt(body.discountPercent);
    const discountPence = parseOptionalInt(body.discountPence);
    if (Number.isNaN(discountPercent) || Number.isNaN(discountPence)) {
      return sendJson(res, 400, { error: 'Invalid discount value' });
    }
    if ((!discountPercent || discountPercent <= 0 || discountPercent > 100) &&
        (!discountPence || discountPence <= 0)) {
      return sendJson(res, 400, { error: 'Provide a valid discount percentage (1-100) or fixed amount' });
    }

    const minNights = parseOptionalInt(body.minNights);
    const maxUses = parseOptionalInt(body.maxUses);
    if (Number.isNaN(minNights) || Number.isNaN(maxUses)) {
      return sendJson(res, 400, { error: 'Invalid minNights or maxUses' });
    }

    const validFrom = parseOptionalDate(body.validFrom);
    const validUntil = parseOptionalDate(body.validUntil);
    if (validFrom === 'INVALID' || validUntil === 'INVALID') {
      return sendJson(res, 400, { error: 'Invalid validity date' });
    }

    try {
      const promoCode = await db.promoCode.create({
        data: {
          code,
          description: typeof body.description === 'string' ? body.description.trim() || null : null,
          discountPercent: discountPercent || null,
          discountPence: discountPence || null,
          minNights: minNights && minNights > 0 ? minNights : null,
          maxUses: maxUses && maxUses > 0 ? maxUses : null,
          validFrom,
          validUntil,
          isActive: body.isActive !== false,
        },
        include: { _count: { select: { bookings: true } } },
      });
      return sendJson(res, 201, { promoCode });
    } catch (error) {
      if (error.code === 'P2002') {
        return sendJson(res, 409, { error: 'Promo code already exists' });
      }
      throw error;
    }
  }

  if (!id || !UUID_RE.test(id)) {
    return sendJson(res, 400, { error: 'Valid promo code ID required' });
  }

  if (req.method === 'PUT' || req.method === 'PATCH') {
    const body = await readJsonBody(req);
    const data = {};

    if (typeof body.code === 'string') {
      const code = body.code.trim().toUpperCase().replace(/\s+/g, '');
      if (!code || code.length < 3 || code.length > 32) {
        return sendJson(res, 400, { error: 'Promo code must be 3 to 32 characters' });
      }
      data.code = code;
    }
    if (body.description !== undefined) {
      data.description = typeof body.description === 'string' ? body.description.trim() || null : null;
    }
    if (body.discountPercent !== undefined) {
      const discountPercent = parseOptionalInt(body.discountPercent);
      if (Number.isNaN(discountPercent)) return sendJson(res, 400, { error: 'Invalid discountPercent' });
      data.discountPercent = discountPercent;
    }
    if (body.discountPence !== undefined) {
      const discountPence = parseOptionalInt(body.discountPence);
      if (Number.isNaN(discountPence)) return sendJson(res, 400, { error: 'Invalid discountPence' });
      data.discountPence = discountPence;
    }
    if (body.minNights !== undefined) {
      const minNights = parseOptionalInt(body.minNights);
      if (Number.isNaN(minNights)) return sendJson(res, 400, { error: 'Invalid minNights' });
      data.minNights = minNights;
    }
    if (body.maxUses !== undefined) {
      const maxUses = parseOptionalInt(body.maxUses);
      if (Number.isNaN(maxUses)) return sendJson(res, 400, { error: 'Invalid maxUses' });
      data.maxUses = maxUses;
    }
    if (body.validFrom !== undefined) {
      const validFrom = parseOptionalDate(body.validFrom);
      if (validFrom === 'INVALID') return sendJson(res, 400, { error: 'Invalid validFrom date' });
      data.validFrom = validFrom;
    }
    if (body.validUntil !== undefined) {
      const validUntil = parseOptionalDate(body.validUntil);
      if (validUntil === 'INVALID') return sendJson(res, 400, { error: 'Invalid validUntil date' });
      data.validUntil = validUntil;
    }
    if (typeof body.isActive === 'boolean') {
      data.isActive = body.isActive;
    }

    try {
      const promoCode = await db.promoCode.update({
        where: { id },
        data,
        include: { _count: { select: { bookings: true } } },
      });
      return sendJson(res, 200, { promoCode });
    } catch (error) {
      if (error.code === 'P2025') return sendJson(res, 404, { error: 'Promo code not found' });
      if (error.code === 'P2002') return sendJson(res, 409, { error: 'Promo code already exists' });
      throw error;
    }
  }

  if (req.method === 'DELETE') {
    try {
      await db.promoCode.delete({ where: { id } });
      return sendJson(res, 200, { ok: true });
    } catch (error) {
      if (error.code === 'P2025') return sendJson(res, 404, { error: 'Promo code not found' });
      throw error;
    }
  }

  return sendJson(res, 405, { error: 'Method not allowed' });
}

async function validatePromoCode(db, codeRaw, nights, subtotalPence) {
  const code = typeof codeRaw === 'string' ? codeRaw.trim().toUpperCase().replace(/\s+/g, '') : '';
  if (!code) return { valid: false, error: 'Promo code is required' };

  const promo = await db.promoCode.findUnique({ where: { code } });
  if (!promo || !promo.isActive) {
    return { valid: false, error: 'Promo code is invalid or inactive' };
  }
  const now = new Date();
  if (promo.validFrom && now < promo.validFrom) {
    return { valid: false, error: 'Promo code is not yet active' };
  }
  if (promo.validUntil && now > promo.validUntil) {
    return { valid: false, error: 'Promo code has expired' };
  }
  if (promo.maxUses && promo.usedCount >= promo.maxUses) {
    return { valid: false, error: 'Promo code usage limit reached' };
  }
  if (promo.minNights && Number(nights) < promo.minNights) {
    return { valid: false, error: `Promo code requires a minimum stay of ${promo.minNights} nights` };
  }

  let discountPence = 0;
  if (promo.discountPercent && promo.discountPercent > 0) {
    discountPence = Math.round((Math.max(0, Number(subtotalPence) || 0) * promo.discountPercent) / 100);
  } else if (promo.discountPence && promo.discountPence > 0) {
    discountPence = promo.discountPence;
  }
  discountPence = Math.min(Math.max(0, Number(subtotalPence) || 0), discountPence);

  return { valid: true, promo, discountPence };
}

async function handlePublicPromoValidate(req, res, db) {
  if (req.method !== 'GET') {
    return sendJson(res, 405, { error: 'Method not allowed' });
  }
  const urlObj = new URL(req.url, 'http://localhost');
  const code = urlObj.searchParams.get('code') || '';
  const nights = Math.max(1, Number(urlObj.searchParams.get('nights')) || 1);
  const subtotalPence = Math.max(0, Number(urlObj.searchParams.get('subtotalPence')) || 0);

  const [result, taxSetting] = await Promise.all([
    validatePromoCode(db, code, nights, subtotalPence),
    db.siteSetting.findUnique({ where: { key: 'tax_percent' } }),
  ]);
  if (!result.valid) {
    return sendJson(res, 400, { error: result.error });
  }
  const taxPercent = Number.isFinite(Number(taxSetting?.value))
    ? Math.max(0, Number(taxSetting.value))
    : 0;
  const taxableBase = Math.max(0, subtotalPence - result.discountPence);
  const taxesPence = Math.round((taxableBase * taxPercent) / 100);

  return sendJson(res, 200, {
    valid: true,
    promo: {
      id: result.promo.id,
      code: result.promo.code,
      description: result.promo.description,
      discountPercent: result.promo.discountPercent,
      discountPence: result.promo.discountPence,
      minNights: result.promo.minNights,
    },
    discountPence: result.discountPence,
    taxPercent,
    taxesPence,
  });
}

async function handlePublicPromoCodes(req, res, db) {
  if (req.method !== 'GET') {
    return sendJson(res, 405, { error: 'Method not allowed' });
  }
  const now = new Date();
  const rows = await db.promoCode.findMany({
    where: {
      isActive: true,
      AND: [
        { OR: [{ validFrom: null }, { validFrom: { lte: now } }] },
        { OR: [{ validUntil: null }, { validUntil: { gte: now } }] },
      ],
    },
    orderBy: { createdAt: 'desc' },
    select: {
      id: true,
      code: true,
      description: true,
      discountPercent: true,
      discountPence: true,
      minNights: true,
      maxUses: true,
      usedCount: true,
      validUntil: true,
    },
  });

  const promoCodes = rows
    .filter(p => !p.maxUses || p.usedCount < p.maxUses)
    .map(({ maxUses, usedCount, ...rest }) => rest);

  return sendJson(res, 200, { promoCodes });
}

module.exports = handlePromoCodes;
module.exports.validatePromoCode = validatePromoCode;
module.exports.handlePublicPromoValidate = handlePublicPromoValidate;
module.exports.handlePublicPromoCodes = handlePublicPromoCodes;
