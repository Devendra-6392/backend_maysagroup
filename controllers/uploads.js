const crypto = require('node:crypto');
const { cloudinary } = require('../config/config');
const { sendJson, readJsonBody, requireAdmin } = require('../config/http');

const DATA_URL_RE = /^data:image\/(png|jpe?g|webp|gif|avif);base64,[A-Za-z0-9+/=]+$/i;

function signParams(params, apiSecret) {
  const toSign = Object.keys(params)
    .filter(k => params[k] !== undefined && params[k] !== null && params[k] !== '')
    .sort()
    .map(k => `${k}=${params[k]}`)
    .join('&');
  return crypto.createHash('sha1').update(`${toSign}${apiSecret}`).digest('hex');
}

async function resolveCloudinaryConfig(db) {
  let { cloudName, apiKey, apiSecret, uploadPreset } = cloudinary;
  if ((!apiKey || !apiSecret) && !uploadPreset) {
    const presetRow = await db.siteSetting
      .findUnique({ where: { key: 'cloudinary_upload_preset' } })
      .catch(() => null);
    if (presetRow?.value) uploadPreset = presetRow.value.trim();
  }
  return { cloudName: cloudName || 'dvj9sceam', apiKey, apiSecret, uploadPreset };
}

async function handleUploads(req, res, db, action) {
  const admin = await requireAdmin(req, res, db);
  if (!admin) return;

  const cfg = await resolveCloudinaryConfig(db);

  if (req.method === 'GET' && action === 'config') {
    const mode =
      cfg.apiKey && cfg.apiSecret
        ? 'signed'
        : cfg.uploadPreset
          ? 'unsigned'
          : 'unconfigured';
    return sendJson(res, 200, {
      cloudName: cfg.cloudName,
      configured: mode !== 'unconfigured',
      mode,
    });
  }

  if (req.method === 'POST' && action === 'image') {
    const body = await readJsonBody(req, 15 * 1024 * 1024);
    const dataUrl = typeof body.dataUrl === 'string' ? body.dataUrl.trim() : '';
    if (!DATA_URL_RE.test(dataUrl)) {
      return sendJson(res, 400, {
        error: 'Valid image file (PNG, JPG, WEBP, GIF, AVIF) is required',
      });
    }

    const folder =
      typeof body.folder === 'string' && /^[a-z0-9/_-]+$/i.test(body.folder.trim())
        ? body.folder.trim()
        : 'harleystreet';

    if ((!cfg.apiKey || !cfg.apiSecret) && !cfg.uploadPreset) {
      return sendJson(res, 400, {
        error:
          'Cloudinary credentials missing: add CLOUDINARY_API_KEY & CLOUDINARY_API_SECRET (or CLOUDINARY_UPLOAD_PRESET) in backend/.env for cloud ' +
          cfg.cloudName,
      });
    }

    const form = new FormData();
    form.append('file', dataUrl);
    form.append('folder', folder);

    if (cfg.apiKey && cfg.apiSecret) {
      const timestamp = Math.floor(Date.now() / 1000);
      const signature = signParams({ folder, timestamp }, cfg.apiSecret);
      form.append('api_key', cfg.apiKey);
      form.append('timestamp', String(timestamp));
      form.append('signature', signature);
    } else {
      form.append('upload_preset', cfg.uploadPreset);
    }

    const uploadRes = await fetch(
      `https://api.cloudinary.com/v1_1/${encodeURIComponent(cfg.cloudName)}/image/upload`,
      { method: 'POST', body: form }
    );
    const uploadData = await uploadRes.json().catch(() => ({}));
    if (!uploadRes.ok || !uploadData.secure_url) {
      return sendJson(res, 502, {
        error: uploadData.error?.message || 'Cloudinary upload failed',
      });
    }

    return sendJson(res, 201, {
      url: uploadData.secure_url,
      publicId: uploadData.public_id,
      width: uploadData.width,
      height: uploadData.height,
      format: uploadData.format,
    });
  }

  return sendJson(res, 405, { error: 'Method not allowed' });
}

module.exports = { handleUploads, signParams };
