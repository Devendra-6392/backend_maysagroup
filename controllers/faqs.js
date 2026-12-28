const { sendJson, readJsonBody, requireAdmin } = require('../config/http');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function handleFaqs(req, res, db, id) {
  const urlObj = new URL(req.url, 'http://localhost');

  if (req.method === 'GET' && !id) {
    const where = {};
    if (urlObj.searchParams.get('published') === 'true') {
      where.isPublished = true;
    }
    const faqs = await db.faq.findMany({
      where,
      orderBy: [{ displayOrder: 'asc' }, { createdAt: 'asc' }],
    });
    return sendJson(res, 200, { faqs });
  }

  const admin = await requireAdmin(req, res, db, 'faqs');
  if (!admin) return;

  if (req.method === 'POST' && !id) {
    const body = await readJsonBody(req);
    const question = typeof body.question === 'string' ? body.question.trim() : '';
    const answer = typeof body.answer === 'string' ? body.answer.trim() : '';
    if (!question || !answer) {
      return sendJson(res, 400, { error: 'Question and answer are required' });
    }
    const category =
      typeof body.category === 'string' && body.category.trim()
        ? body.category.trim().toLowerCase()
        : 'general';
    const displayOrder = Number.isFinite(Number(body.displayOrder)) ? Number(body.displayOrder) : 0;

    const faq = await db.faq.create({
      data: {
        question,
        answer,
        category,
        displayOrder,
        isPublished: body.isPublished !== false,
      },
    });
    return sendJson(res, 201, { faq });
  }

  if (!id || !UUID_RE.test(id)) {
    return sendJson(res, 400, { error: 'Valid FAQ ID required' });
  }

  if (req.method === 'PUT' || req.method === 'PATCH') {
    const body = await readJsonBody(req);
    const data = {};
    if (typeof body.question === 'string') {
      const q = body.question.trim();
      if (!q) return sendJson(res, 400, { error: 'Question cannot be empty' });
      data.question = q;
    }
    if (typeof body.answer === 'string') {
      const a = body.answer.trim();
      if (!a) return sendJson(res, 400, { error: 'Answer cannot be empty' });
      data.answer = a;
    }
    if (typeof body.category === 'string' && body.category.trim()) {
      data.category = body.category.trim().toLowerCase();
    }
    if (body.displayOrder !== undefined && Number.isFinite(Number(body.displayOrder))) {
      data.displayOrder = Number(body.displayOrder);
    }
    if (typeof body.isPublished === 'boolean') {
      data.isPublished = body.isPublished;
    }

    try {
      const faq = await db.faq.update({ where: { id }, data });
      return sendJson(res, 200, { faq });
    } catch (error) {
      if (error.code === 'P2025') return sendJson(res, 404, { error: 'FAQ not found' });
      throw error;
    }
  }

  if (req.method === 'DELETE') {
    try {
      await db.faq.delete({ where: { id } });
      return sendJson(res, 200, { ok: true });
    } catch (error) {
      if (error.code === 'P2025') return sendJson(res, 404, { error: 'FAQ not found' });
      throw error;
    }
  }

  return sendJson(res, 405, { error: 'Method not allowed' });
}

module.exports = handleFaqs;
