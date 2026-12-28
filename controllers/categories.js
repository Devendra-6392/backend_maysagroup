const { sendJson, readJsonBody, requireAdmin, slugify } = require('../config/http');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function handleCategories(req, res, db, id) {
  if (req.method === 'GET' && !id) {
    const categories = await db.category.findMany({
      orderBy: [{ displayOrder: 'asc' }, { name: 'asc' }],
      include: { _count: { select: { properties: true } } },
    });
    return sendJson(res, 200, { categories });
  }

  const admin = await requireAdmin(req, res, db, 'categories');
  if (!admin) return;

  if (req.method === 'POST' && !id) {
    const body = await readJsonBody(req);
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const slug = slugify(body.slug || name);
    if (!name || !slug) {
      return sendJson(res, 400, { error: 'Category name is required' });
    }
    const displayOrder = Number.isFinite(Number(body.displayOrder)) ? Number(body.displayOrder) : 0;
    try {
      const category = await db.category.create({
        data: {
          name,
          slug,
          description: typeof body.description === 'string' ? body.description.trim() || null : null,
          icon: typeof body.icon === 'string' ? body.icon.trim() || null : null,
          displayOrder,
          isActive: body.isActive !== false,
        },
        include: { _count: { select: { properties: true } } },
      });
      return sendJson(res, 201, { category });
    } catch (error) {
      if (error.code === 'P2002') {
        return sendJson(res, 409, { error: 'Category with this name or slug already exists' });
      }
      throw error;
    }
  }

  if (!id || !UUID_RE.test(id)) {
    return sendJson(res, 400, { error: 'Valid category ID required' });
  }

  if (req.method === 'PUT' || req.method === 'PATCH') {
    const body = await readJsonBody(req);
    const data = {};
    if (typeof body.name === 'string') {
      const trimmed = body.name.trim();
      if (!trimmed) return sendJson(res, 400, { error: 'Category name cannot be empty' });
      data.name = trimmed;
    }
    if (typeof body.slug === 'string') {
      const normalized = slugify(body.slug);
      if (!normalized) return sendJson(res, 400, { error: 'Invalid category slug' });
      data.slug = normalized;
    }
    if (body.description !== undefined) {
      data.description = typeof body.description === 'string' ? body.description.trim() || null : null;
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
      const category = await db.category.update({
        where: { id },
        data,
        include: { _count: { select: { properties: true } } },
      });
      return sendJson(res, 200, { category });
    } catch (error) {
      if (error.code === 'P2025') return sendJson(res, 404, { error: 'Category not found' });
      if (error.code === 'P2002') return sendJson(res, 409, { error: 'Category name or slug already exists' });
      throw error;
    }
  }

  if (req.method === 'DELETE') {
    try {
      await db.category.delete({ where: { id } });
      return sendJson(res, 200, { ok: true });
    } catch (error) {
      if (error.code === 'P2025') return sendJson(res, 404, { error: 'Category not found' });
      if (error.code === 'P2003') {
        return sendJson(res, 409, { error: 'Cannot delete category with assigned properties' });
      }
      throw error;
    }
  }

  return sendJson(res, 405, { error: 'Method not allowed' });
}

module.exports = handleCategories;
