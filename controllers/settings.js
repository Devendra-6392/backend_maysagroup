const { sendJson, readJsonBody, requireAdmin } = require('../config/http');

const KEY_RE = /^[a-z0-9_.-]{2,64}$/i;

async function handleSettings(req, res, db, keyParam) {
  if (req.method === 'GET' && !keyParam) {
    const settings = await db.siteSetting.findMany({ orderBy: { key: 'asc' } });
    const map = Object.fromEntries(settings.map(s => [s.key, s.value]));
    return sendJson(res, 200, { settings, map });
  }

  const admin = await requireAdmin(req, res, db, 'settings');
  if (!admin) return;

  if ((req.method === 'PUT' || req.method === 'POST') && !keyParam) {
    const body = await readJsonBody(req);
    const items = Array.isArray(body.settings) ? body.settings : [body];
    const validItems = [];

    for (const item of items) {
      const key = typeof item?.key === 'string' ? item.key.trim().toLowerCase() : '';
      if (!KEY_RE.test(key)) {
        return sendJson(res, 400, { error: `Invalid setting key: "${item?.key || ''}"` });
      }
      const value = item.value === undefined || item.value === null ? '' : String(item.value);
      const description =
        typeof item.description === 'string' ? item.description.trim() || null : undefined;
      validItems.push({ key, value, description });
    }

    const saved = [];
    for (const item of validItems) {
      const row = await db.siteSetting.upsert({
        where: { key: item.key },
        update: {
          value: item.value,
          ...(item.description !== undefined ? { description: item.description } : {}),
        },
        create: {
          key: item.key,
          value: item.value,
          description: item.description ?? null,
        },
      });
      saved.push(row);
    }

    return sendJson(res, 200, { settings: saved });
  }

  if (req.method === 'DELETE' && keyParam) {
    const key = decodeURIComponent(keyParam).trim().toLowerCase();
    if (!KEY_RE.test(key)) {
      return sendJson(res, 400, { error: 'Invalid setting key' });
    }
    try {
      await db.siteSetting.delete({ where: { key } });
      return sendJson(res, 200, { ok: true });
    } catch (error) {
      if (error.code === 'P2025') return sendJson(res, 404, { error: 'Setting not found' });
      throw error;
    }
  }

  return sendJson(res, 405, { error: 'Method not allowed' });
}

module.exports = handleSettings;
