const { sendJson, readJsonBody, requireAdmin, slugify } = require('../config/http');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseCoord(val) {
  if (val === null || val === undefined || val === '') return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : NaN;
}

async function handleLocations(req, res, db, id) {
  if (req.method === 'GET' && !id) {
    const urlObj = new URL(req.url, 'http://localhost');
    const activeOnly = urlObj.searchParams.get('activeOnly') === 'true';
    const locations = await db.location.findMany({
      where: activeOnly ? { isActive: true } : undefined,
      orderBy: [{ displayOrder: 'asc' }, { name: 'asc' }],
      include: { _count: { select: { properties: true } } },
    });
    return sendJson(res, 200, { locations });
  }

  const admin = await requireAdmin(req, res, db, 'locations');
  if (!admin) return;

  if (req.method === 'POST' && !id) {
    const body = await readJsonBody(req);
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const slug = slugify(body.slug || name);
    if (!name || !slug) {
      return sendJson(res, 400, { error: 'Location name is required' });
    }
    const latitude = parseCoord(body.latitude);
    const longitude = parseCoord(body.longitude);
    if (Number.isNaN(latitude) || Number.isNaN(longitude)) {
      return sendJson(res, 400, { error: 'Invalid latitude or longitude' });
    }
    const displayOrder = Number.isFinite(Number(body.displayOrder)) ? Number(body.displayOrder) : 0;

    try {
      const location = await db.location.create({
        data: {
          name,
          slug,
          city: typeof body.city === 'string' && body.city.trim() ? body.city.trim() : 'London',
          postcodePrefix:
            typeof body.postcodePrefix === 'string' ? body.postcodePrefix.trim().toUpperCase() || null : null,
          description: typeof body.description === 'string' ? body.description.trim() || null : null,
          icon: typeof body.icon === 'string' ? body.icon.trim() || null : null,
          heroImageUrl: typeof body.heroImageUrl === 'string' ? body.heroImageUrl.trim() || null : null,
          latitude,
          longitude,
          displayOrder,
          isActive: body.isActive !== false,
        },
        include: { _count: { select: { properties: true } } },
      });
      return sendJson(res, 201, { location });
    } catch (error) {
      if (error.code === 'P2002') {
        return sendJson(res, 409, { error: 'Location with this name or slug already exists' });
      }
      throw error;
    }
  }

  if (!id || !UUID_RE.test(id)) {
    return sendJson(res, 400, { error: 'Valid location ID required' });
  }

  if (req.method === 'PUT' || req.method === 'PATCH') {
    const body = await readJsonBody(req);
    const data = {};
    if (typeof body.name === 'string') {
      const trimmed = body.name.trim();
      if (!trimmed) return sendJson(res, 400, { error: 'Location name cannot be empty' });
      data.name = trimmed;
    }
    if (typeof body.slug === 'string') {
      const normalized = slugify(body.slug);
      if (!normalized) return sendJson(res, 400, { error: 'Invalid location slug' });
      data.slug = normalized;
    }
    if (typeof body.city === 'string' && body.city.trim()) {
      data.city = body.city.trim();
    }
    if (body.postcodePrefix !== undefined) {
      data.postcodePrefix =
        typeof body.postcodePrefix === 'string' ? body.postcodePrefix.trim().toUpperCase() || null : null;
    }
    if (body.description !== undefined) {
      data.description = typeof body.description === 'string' ? body.description.trim() || null : null;
    }
    if (body.icon !== undefined) {
      data.icon = typeof body.icon === 'string' ? body.icon.trim() || null : null;
    }
    if (body.heroImageUrl !== undefined) {
      data.heroImageUrl = typeof body.heroImageUrl === 'string' ? body.heroImageUrl.trim() || null : null;
    }
    if (body.latitude !== undefined) {
      const latitude = parseCoord(body.latitude);
      if (Number.isNaN(latitude)) return sendJson(res, 400, { error: 'Invalid latitude' });
      data.latitude = latitude;
    }
    if (body.longitude !== undefined) {
      const longitude = parseCoord(body.longitude);
      if (Number.isNaN(longitude)) return sendJson(res, 400, { error: 'Invalid longitude' });
      data.longitude = longitude;
    }
    if (body.displayOrder !== undefined && Number.isFinite(Number(body.displayOrder))) {
      data.displayOrder = Number(body.displayOrder);
    }
    if (typeof body.isActive === 'boolean') {
      data.isActive = body.isActive;
    }

    try {
      const location = await db.location.update({
        where: { id },
        data,
        include: { _count: { select: { properties: true } } },
      });
      return sendJson(res, 200, { location });
    } catch (error) {
      if (error.code === 'P2025') return sendJson(res, 404, { error: 'Location not found' });
      if (error.code === 'P2002') return sendJson(res, 409, { error: 'Location name or slug already exists' });
      throw error;
    }
  }

  if (req.method === 'DELETE') {
    try {
      await db.location.delete({ where: { id } });
      return sendJson(res, 200, { ok: true });
    } catch (error) {
      if (error.code === 'P2025') return sendJson(res, 404, { error: 'Location not found' });
      if (error.code === 'P2003') {
        return sendJson(res, 409, { error: 'Cannot delete location with assigned properties' });
      }
      throw error;
    }
  }

  return sendJson(res, 405, { error: 'Method not allowed' });
}

module.exports = handleLocations;
