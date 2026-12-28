const fs = require('node:fs');
const path = require('node:path');
const { sendJson, readJsonBody } = require('../config/http');

const VALID_LANGS = new Set([
  'ar',
  'fr',
  'es',
  'de',
  'it',
  'pt',
  'nl',
  'tr',
  'hi',
  'ur',
  'zh-CN',
  'ja',
  'ko',
  'ru',
]);

const CACHE_FILE = path.resolve(__dirname, '../.translation-cache.json');
const MAX_CACHE_PER_LANG = 4000;

// In-memory map: targetLang -> Map(sourceText -> translatedText)
const cache = new Map();
let cacheLoaded = false;
let flushTimer = null;

function ensureCacheLoaded() {
  if (cacheLoaded) return;
  cacheLoaded = true;
  try {
    if (!fs.existsSync(CACHE_FILE)) return;
    const raw = fs.readFileSync(CACHE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      for (const [lang, entries] of Object.entries(parsed)) {
        if (!VALID_LANGS.has(lang) || !entries || typeof entries !== 'object') continue;
        cache.set(lang, new Map(Object.entries(entries)));
      }
    }
  } catch {
    // Ignore corrupt or missing cache file
  }
}

function scheduleCacheFlush() {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    try {
      const obj = {};
      for (const [lang, map] of cache.entries()) {
        const entries = Array.from(map.entries()).slice(-MAX_CACHE_PER_LANG);
        obj[lang] = Object.fromEntries(entries);
      }
      fs.writeFileSync(CACHE_FILE, JSON.stringify(obj), 'utf8');
    } catch {
      // Non-fatal if cache write fails
    }
  }, 1500);
  if (typeof flushTimer.unref === 'function') {
    flushTimer.unref();
  }
}

function getLangMap(lang) {
  ensureCacheLoaded();
  let map = cache.get(lang);
  if (!map) {
    map = new Map();
    cache.set(lang, map);
  }
  return map;
}

async function translateWithGoogleCloudApi(texts, targetLang) {
  const apiKey = process.env.GOOGLE_TRANSLATE_API_KEY;
  if (!apiKey) return null;

  const url = `https://translation.googleapis.com/language/translate/v2?key=${encodeURIComponent(
    apiKey
  )}`;

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      q: texts,
      source: 'en',
      target: targetLang,
      format: 'text',
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Google Cloud Translate API error (${res.status}): ${errText}`);
  }

  const data = await res.json();
  const translatedList = data?.data?.translations;
  if (!Array.isArray(translatedList) || translatedList.length !== texts.length) {
    throw new Error('Unexpected Google Cloud Translate API payload');
  }

  return translatedList.map((item, idx) => item?.translatedText || texts[idx]);
}

async function translateWithGemini(texts, targetLang) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;

  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${encodeURIComponent(
    apiKey
  )}`;

  const prompt = [
    `Translate each English string in this JSON array into language code "${targetLang}".`,
    'Keep currency amounts (£, GBP), property street names/postcodes where natural, and return ONLY a valid JSON array of strings of the exact same length and order.',
    JSON.stringify(texts),
  ].join('\n');

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.1 },
    }),
  });

  if (!res.ok) {
    throw new Error(`Gemini translation error (${res.status})`);
  }

  const data = await res.json();
  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  const match = rawText.match(/\[[\s\S]*\]/);
  if (!match) {
    throw new Error('Gemini did not return a JSON array');
  }
  const parsed = JSON.parse(match[0]);
  if (!Array.isArray(parsed) || parsed.length !== texts.length) {
    throw new Error('Gemini translation array length mismatch');
  }
  return parsed.map((val, idx) => (typeof val === 'string' && val.trim() ? val : texts[idx]));
}

async function translateSingleMyMemory(text, targetLang) {
  const langCode = targetLang === 'zh-CN' ? 'zh-CN' : targetLang;
  const emailParam = process.env.MYMEMORY_CONTACT_EMAIL
    ? `&de=${encodeURIComponent(process.env.MYMEMORY_CONTACT_EMAIL)}`
    : '';
  const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(
    text
  )}&langpair=en|${encodeURIComponent(langCode)}${emailParam}`;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return text;
    const data = await res.json();
    const translated = data?.responseData?.translatedText;
    if (
      typeof translated === 'string' &&
      translated.trim() &&
      data?.responseStatus === 200 &&
      !translated.includes('MYMEMORY WARNING')
    ) {
      return translated;
    }
    return text;
  } catch {
    return text;
  }
}

async function translateWithMyMemoryBatch(texts, targetLang) {
  const results = new Array(texts.length);
  let cursor = 0;
  const concurrency = Math.min(5, texts.length);

  async function worker() {
    while (cursor < texts.length) {
      const idx = cursor++;
      results[idx] = await translateSingleMyMemory(texts[idx], targetLang);
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return results;
}

async function handleTranslate(req, res) {
  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed' });
  }

  const body = await readJsonBody(req);
  const targetLang = typeof body.targetLang === 'string' ? body.targetLang.trim() : '';

  if (targetLang === 'en') {
    const texts = Array.isArray(body.texts) ? body.texts : [];
    const translations = {};
    for (const item of texts) {
      if (typeof item === 'string') translations[item] = item;
    }
    return sendJson(res, 200, { targetLang: 'en', provider: 'identity', translations });
  }

  if (!VALID_LANGS.has(targetLang)) {
    return sendJson(res, 400, { error: 'Unsupported target language' });
  }

  if (!Array.isArray(body.texts)) {
    return sendJson(res, 400, { error: 'texts array is required' });
  }

  const uniqueTexts = [];
  const seen = new Set();
  for (const item of body.texts) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 1000 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    uniqueTexts.push(trimmed);
    if (uniqueTexts.length >= 100) break;
  }

  const langMap = getLangMap(targetLang);
  const translations = {};
  const missing = [];

  for (const text of uniqueTexts) {
    if (langMap.has(text)) {
      translations[text] = langMap.get(text);
    } else {
      missing.push(text);
    }
  }

  let provider = 'cache';
  if (missing.length > 0) {
    let translatedMissing = null;

    if (process.env.GOOGLE_TRANSLATE_API_KEY) {
      try {
        translatedMissing = await translateWithGoogleCloudApi(missing, targetLang);
        provider = 'google-cloud';
      } catch (err) {
        console.error('Google Cloud Translate fallback:', err.message);
      }
    }

    if (!translatedMissing && process.env.GEMINI_API_KEY) {
      try {
        translatedMissing = await translateWithGemini(missing, targetLang);
        provider = 'gemini';
      } catch (err) {
        console.error('Gemini Translate fallback:', err.message);
      }
    }

    if (!translatedMissing) {
      translatedMissing = await translateWithMyMemoryBatch(missing, targetLang);
      provider = 'mymemory';
    }

    let cachedNew = false;
    for (let i = 0; i < missing.length; i++) {
      const source = missing[i];
      const target = translatedMissing[i] || source;
      translations[source] = target;
      if (target !== source || provider === 'google-cloud') {
        langMap.set(source, target);
        cachedNew = true;
      }
    }
    if (cachedNew) {
      scheduleCacheFlush();
    }
  }

  return sendJson(res, 200, {
    targetLang,
    provider,
    translations,
  });
}

module.exports = handleTranslate;
