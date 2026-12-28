const { sendJson, readJsonBody, requireAdmin, slugify } = require('../config/http');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AMENITY_GROUPS = new Set([
  'ESSENTIALS',
  'KITCHEN_DINING',
  'BATHROOM',
  'COMFORT',
  'SAFETY',
  'ACCESSIBILITY',
]);

async function handleAmenities(req, res, db, id) {
  if (req.method === 'GET' && !id) {
    const amenities = await db.amenity.findMany({
      orderBy: [{ group: 'asc' }, { displayOrder: 'asc' }, { name: 'asc' }],
      include: { _count: { select: { properties: true } } },
    });
    return sendJson(res, 200, { amenities });
  }

  const admin = await requireAdmin(req, res, db, 'amenities');
  if (!admin) return;

  if (req.method === 'POST' && !id) {
    const body = await readJsonBody(req);
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const slug = slugify(body.slug || name);
    const group = typeof body.group === 'string' ? body.group.trim().toUpperCase() : 'ESSENTIALS';
    if (!name || !slug) {
      return sendJson(res, 400, { error: 'Amenity name is required' });
    }
    if (!AMENITY_GROUPS.has(group)) {
      return sendJson(res, 400, { error: 'Invalid amenity group' });
    }
    const displayOrder = Number.isFinite(Number(body.displayOrder)) ? Number(body.displayOrder) : 0;
    try {
      const amenity = await db.amenity.create({
        data: {
          name,
          slug,
          group,
          icon: typeof body.icon === 'string' ? body.icon.trim() || null : null,
          displayOrder,
          isActive: body.isActive !== false,
        },
        include: { _count: { select: { properties: true } } },
      });
      return sendJson(res, 201, { amenity });
    } catch (error) {
      if (error.code === 'P2002') {
        return sendJson(res, 409, { error: 'Amenity with this name or slug already exists' });
      }
      throw error;
    }
  }

  if (!id || !UUID_RE.test(id)) {
    return sendJson(res, 400, { error: 'Valid amenity ID required' });
  }

  if (req.method === 'PUT' || req.method === 'PATCH') {
    const body = await readJsonBody(req);
    const data = {};
    if (typeof body.name === 'string') {
      const trimmed = body.name.trim();
      if (!trimmed) return sendJson(res, 400, { error: 'Amenity name cannot be empty' });
      data.name = trimmed;
    }
    if (typeof body.slug === 'string') {
      const normalized = slugify(body.slug);
      if (!normalized) return sendJson(res, 400, { error: 'Invalid amenity slug' });
      data.slug = normalized;
    }
    if (typeof body.group === 'string') {
      const group = body.group.trim().toUpperCase();
      if (!AMENITY_GROUPS.has(group)) return sendJson(res, 400, { error: 'Invalid amenity group' });
      data.group = group;
    }
    if (body.icon !== undefined) {
      data.icon = typeof body.icon === 'string' ? body.icon.trim() || null : null;
    }
    if (body.displayOrder !== undefined && Number.isFinite(Number(body.displayOrder))) {
      data.displayOrder = Number(body.displayOrder);
    }
    if (typeof body.isActive === 'boolean') {
      data.isActive = body.isActive;
    }

    try {
      const amenity = await db.amenity.update({
        where: { id },
        data,
        include: { _count: { select: { properties: true } } },
      });
      return sendJson(res, 200, { amenity });
    } catch (error) {
      if (error.code === 'P2025') return sendJson(res, 404, { error: 'Amenity not found' });
      if (error.code === 'P2002') return sendJson(res, 409, { error: 'Amenity name or slug already exists' });
      throw error;
    }
  }

  if (req.method === 'DELETE') {
    try {
      await db.amenity.delete({ where: { id } });
      return sendJson(res, 200, { ok: true });
    } catch (error) {
      if (error.code === 'P2025') return sendJson(res, 404, { error: 'Amenity not found' });
      throw error;
    }
  }

  return sendJson(res, 405, { error: 'Method not allowed' });
}

module.exports = handleAmenities;
