/**
 * Vite plugin: physical storage under public/assets/
 *   models/          — .vrm / .glb files
 *   backgrounds/     — background images
 *   data/*.json      — settings, presets, cameras, model catalog, etc.
 *
 * API (dev + preview):
 *   GET/PUT  /api/assets/data/:name.json
 *   GET      /api/assets/models
 *   POST     /api/assets/models?filename=&name=
 *   PATCH    /api/assets/models/:id   { name }
 *   DELETE   /api/assets/models/:id
 *   POST     /api/assets/backgrounds?filename=
 *   DELETE   /api/assets/backgrounds/:filename
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnv } from 'vite';
import {
  CAPTION_POSITIONS,
  EFFECTS,
  OVERLAY_KINDS,
  overlaysForDevice,
  sanitizeCue,
} from '../js/podcastSplitEditCatalog.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const ASSETS = path.join(ROOT, 'public', 'assets');
const MODELS_DIR = path.join(ASSETS, 'models');
const BACKGROUNDS_DIR = path.join(ASSETS, 'backgrounds');
const DATA_DIR = path.join(ASSETS, 'data');
const RECORDINGS_DIR = path.join(ASSETS, 'recordings');
const OUTPUTS_DIR = path.join(ASSETS, 'outputs');
const MODELS_INDEX = path.join(DATA_DIR, 'models.json');

const DATA_ALLOW = new Set([
  'models',
  'settings',
  'presets',
  'background',
  'cameras',
  'selection',
  'record',
]);

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function safeName(name) {
  return String(name || '')
    .replace(/[/\\?%*:|"<>]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

function safeId(id) {
  const s = String(id || '');
  if (!/^[\w.-]+$/.test(s)) return null;
  return s;
}

function sanitizeRawName(input) {
  const cleaned = String(input || '')
    .trim()
    .replace(/\.webm$/i, '')
    .replace(/[^a-zA-Z0-9 _-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  if (!cleaned || cleaned.length > 80) return '';
  return cleaned;
}

function storedMediaFile(dir, name, ext) {
  const safe = sanitizeRawName(name);
  const extension = ext === 'mp4' ? '.mp4' : '.webm';
  if (!safe) return null;
  const root = path.resolve(dir);
  const file = path.resolve(root, `${safe}${extension}`);
  if (file !== path.join(root, `${safe}${extension}`)) return null;
  return {
    safe,
    file,
    url: `assets/${path.basename(root)}/${safe}${extension}`,
  };
}

function recordingFile(name) {
  return storedMediaFile(RECORDINGS_DIR, name, 'webm');
}

function outputFile(name, ext) {
  return storedMediaFile(OUTPUTS_DIR, name, ext === 'mp4' ? 'mp4' : 'webm');
}

async function writeRecording(req, filePath) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const buf = await readBody(req);
  if (!buf.length) {
    const err = new Error('Empty recording');
    err.status = 400;
    throw err;
  }
  const tmp = `${filePath}.partial`;
  try {
    await fsp.writeFile(tmp, buf);
    await fsp.rename(tmp, filePath);
  } catch (err) {
    await fsp.unlink(tmp).catch(() => {});
    throw err;
  }
}

async function listRecordings() {
  await fsp.mkdir(RECORDINGS_DIR, { recursive: true });
  const entries = await fsp.readdir(RECORDINGS_DIR);
  return entries
    .filter((name) => name.toLowerCase().endsWith('.webm') && !name.endsWith('.partial'))
    .map((name) => name.slice(0, -5))
    .sort((a, b) => a.localeCompare(b));
}

async function ensureDirs() {
  await fsp.mkdir(MODELS_DIR, { recursive: true });
  await fsp.mkdir(BACKGROUNDS_DIR, { recursive: true });
  await fsp.mkdir(DATA_DIR, { recursive: true });
  await fsp.mkdir(RECORDINGS_DIR, { recursive: true });
  await fsp.mkdir(OUTPUTS_DIR, { recursive: true });
  if (!fs.existsSync(MODELS_INDEX)) {
    await fsp.writeFile(
      MODELS_INDEX,
      JSON.stringify(
        {
          models: [],
          selectedModelId: 'default',
          activeModelId: 'default',
        },
        null,
        2
      ),
      'utf8'
    );
  }
  for (const name of ['settings', 'presets', 'background', 'cameras', 'selection', 'record']) {
    const p = path.join(DATA_DIR, `${name}.json`);
    if (!fs.existsSync(p)) {
      const empty =
        name === 'presets'
          ? { presets: [], lastPresetId: '' }
          : name === 'cameras'
            ? { cameras: [] }
            : name === 'background'
              ? { mode: 'camera', blurPx: 12, color: '#0a0e14', imageFile: null }
              : name === 'selection'
                ? { selectedModelId: 'default', activeModelId: 'default', lastPresetId: '' }
                : name === 'record'
                  ? {}
                  : {};
      await fsp.writeFile(p, JSON.stringify(empty, null, 2), 'utf8');
    }
  }
}

async function readModelsIndex() {
  await ensureDirs();
  try {
    const raw = await fsp.readFile(MODELS_INDEX, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      models: Array.isArray(parsed.models) ? parsed.models : [],
      selectedModelId: parsed.selectedModelId || 'default',
      activeModelId: parsed.activeModelId || 'default',
    };
  } catch {
    return { models: [], selectedModelId: 'default', activeModelId: 'default' };
  }
}

async function writeModelsIndex(data) {
  await ensureDirs();
  await fsp.writeFile(MODELS_INDEX, JSON.stringify(data, null, 2), 'utf8');
}

async function handleApi(req, res, url) {
  const pathname = url.pathname;

  if (pathname === '/api/assets/edit/plan' && req.method === 'POST') {
    await editPlan(req, res);
    return true;
  }
  if (pathname === '/api/assets/edit/assets' && req.method === 'GET') {
    await editAssets(url, res);
    return true;
  }

  // ---- JSON data ----
  const dataMatch = pathname.match(/^\/api\/assets\/data\/([a-z0-9_-]+)\.json$/i);
  if (dataMatch) {
    const key = dataMatch[1].toLowerCase();
    if (!DATA_ALLOW.has(key)) {
      sendJson(res, 400, { error: 'Unknown data file' });
      return true;
    }
    const filePath = path.join(DATA_DIR, `${key}.json`);
    if (req.method === 'GET') {
      await ensureDirs();
      try {
        const raw = await fsp.readFile(filePath, 'utf8');
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.end(raw);
      } catch {
        sendJson(res, 200, {});
      }
      return true;
    }
    if (req.method === 'PUT' || req.method === 'POST') {
      const buf = await readBody(req);
      let parsed;
      try {
        parsed = JSON.parse(buf.toString('utf8') || '{}');
      } catch {
        sendJson(res, 400, { error: 'Invalid JSON' });
        return true;
      }
      await ensureDirs();
      await fsp.writeFile(filePath, JSON.stringify(parsed, null, 2), 'utf8');
      sendJson(res, 200, { ok: true });
      return true;
    }
    sendJson(res, 405, { error: 'Method not allowed' });
    return true;
  }

  // ---- Models list ----
  if (pathname === '/api/assets/models' && req.method === 'GET') {
    const index = await readModelsIndex();
    sendJson(res, 200, index);
    return true;
  }

  // ---- Model upload ----
  if (pathname === '/api/assets/models' && req.method === 'POST') {
    const filenameRaw = url.searchParams.get('filename') || 'model.vrm';
    const displayName = safeName(url.searchParams.get('name') || filenameRaw.replace(/\.(vrm|glb)$/i, ''));
    const lower = filenameRaw.toLowerCase();
    const ext = lower.endsWith('.glb') ? '.glb' : lower.endsWith('.vrm') ? '.vrm' : '';
    if (!ext) {
      sendJson(res, 400, { error: 'Only .vrm or .glb files are supported.' });
      return true;
    }
    const id = `m_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const storedName = `${id}${ext}`;
    const dest = path.join(MODELS_DIR, storedName);
    const buf = await readBody(req);
    if (!buf.length) {
      sendJson(res, 400, { error: 'Empty file body' });
      return true;
    }
    await ensureDirs();
    await fsp.writeFile(dest, buf);
    const record = {
      id,
      name: displayName || id,
      size: buf.length,
      type: ext === '.glb' ? 'glb' : 'vrm',
      file: storedName,
      url: `assets/models/${storedName}`,
      builtIn: false,
      addedAt: Date.now(),
    };
    const index = await readModelsIndex();
    index.models.push(record);
    index.activeModelId = id;
    index.selectedModelId = id;
    await writeModelsIndex(index);
    sendJson(res, 200, record);
    return true;
  }

  // ---- Model rename / delete ----
  const modelIdMatch = pathname.match(/^\/api\/assets\/models\/([\w.-]+)$/);
  if (modelIdMatch) {
    const id = safeId(modelIdMatch[1]);
    if (!id) {
      sendJson(res, 400, { error: 'Invalid id' });
      return true;
    }
    if (id === 'default' || id === 'face-glb') {
      sendJson(res, 400, { error: 'Built-in model cannot be modified.' });
      return true;
    }
    const index = await readModelsIndex();
    const idx = index.models.findIndex((m) => m.id === id);
    if (idx < 0) {
      sendJson(res, 404, { error: 'Model not found' });
      return true;
    }
    const record = index.models[idx];

    if (req.method === 'PATCH') {
      const buf = await readBody(req);
      let body = {};
      try {
        body = JSON.parse(buf.toString('utf8') || '{}');
      } catch {
        sendJson(res, 400, { error: 'Invalid JSON' });
        return true;
      }
      const nextName = safeName(body.name);
      if (!nextName) {
        sendJson(res, 400, { error: 'Name cannot be empty.' });
        return true;
      }
      record.name = nextName;
      index.models[idx] = record;
      await writeModelsIndex(index);
      sendJson(res, 200, record);
      return true;
    }

    if (req.method === 'DELETE') {
      if (record.file) {
        try {
          await fsp.unlink(path.join(MODELS_DIR, record.file));
        } catch {
          /* file may already be gone */
        }
      }
      index.models.splice(idx, 1);
      if (index.activeModelId === id) index.activeModelId = 'default';
      if (index.selectedModelId === id) index.selectedModelId = 'default';
      await writeModelsIndex(index);
      sendJson(res, 200, { ok: true });
      return true;
    }

    sendJson(res, 405, { error: 'Method not allowed' });
    return true;
  }

  // ---- Background image upload ----
  if (pathname === '/api/assets/backgrounds' && req.method === 'POST') {
    const filenameRaw = url.searchParams.get('filename') || 'bg.png';
    const lower = filenameRaw.toLowerCase();
    const extMatch = lower.match(/\.(png|jpe?g|webp|gif|avif)$/);
    if (!extMatch) {
      sendJson(res, 400, { error: 'Use a common image format (.png, .jpg, .webp, .gif).' });
      return true;
    }
    const ext = extMatch[0];
    const storedName = `bg_${Date.now()}${ext}`;
    const buf = await readBody(req);
    await ensureDirs();
    await fsp.writeFile(path.join(BACKGROUNDS_DIR, storedName), buf);
    sendJson(res, 200, {
      file: storedName,
      url: `assets/backgrounds/${storedName}`,
      size: buf.length,
    });
    return true;
  }

  const bgMatch = pathname.match(/^\/api\/assets\/backgrounds\/([\w.-]+)$/);
  if (bgMatch && req.method === 'DELETE') {
    const file = safeId(bgMatch[1]);
    if (!file) {
      sendJson(res, 400, { error: 'Invalid filename' });
      return true;
    }
    try {
      await fsp.unlink(path.join(BACKGROUNDS_DIR, file));
    } catch {
      /* ignore */
    }
    sendJson(res, 200, { ok: true });
    return true;
  }

  if (pathname === '/api/assets/recordings' && req.method === 'GET') {
    sendJson(res, 200, { names: await listRecordings() });
    return true;
  }

  if (pathname === '/api/assets/recordings' && req.method === 'POST') {
    const target = recordingFile(url.searchParams.get('name') || req.headers['x-recording-name']);
    if (!target) {
      sendJson(res, 400, { error: 'Enter a name using letters, numbers, spaces, or hyphens' });
      return true;
    }
    await writeRecording(req, target.file);
    sendJson(res, 200, { name: target.safe });
    return true;
  }

  if (pathname === '/api/assets/webhook' && req.method === 'POST') {
    const buf = await readBody(req);
    let body = {};
    try {
      body = JSON.parse(buf.toString('utf8') || '{}');
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON' });
      return true;
    }
    let target;
    try {
      target = new URL(String(body.url || ''));
    } catch {
      sendJson(res, 400, { error: 'Invalid webhook URL' });
      return true;
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      sendJson(res, 400, { error: 'Webhook must be http or https' });
      return true;
    }
    const resp = await fetch(target.href, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body.data ?? {}),
    });
    const text = await resp.text();
    sendJson(res, resp.ok ? 200 : 502, {
      ok: resp.ok,
      status: resp.status,
      body: text.slice(0, 500),
    });
    return true;
  }

  if (pathname === '/api/assets/outputs' && req.method === 'POST') {
    const ext = url.searchParams.get('ext') === 'mp4' ? 'mp4' : 'webm';
    const target = outputFile(url.searchParams.get('name') || req.headers['x-recording-name'], ext);
    if (!target) {
      sendJson(res, 400, { error: 'Invalid output name' });
      return true;
    }
    await writeRecording(req, target.file);
    sendJson(res, 200, { name: target.safe, url: target.url });
    return true;
  }

  const recMatch = pathname.match(/^\/api\/assets\/recordings\/([^/]+)$/);
  if (recMatch && req.method === 'DELETE') {
    const target = recordingFile(decodeURIComponent(recMatch[1]));
    if (!target) {
      sendJson(res, 400, { error: 'Invalid recording name' });
      return true;
    }
    try {
      await fsp.unlink(target.file);
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
      sendJson(res, 404, { error: 'Recording not found' });
      return true;
    }
    res.statusCode = 204;
    res.end();
    return true;
  }

  return false;
}

function editKeys() {
  const env = loadEnv(process.env.NODE_ENV === 'production' ? 'production' : 'development', ROOT, '');
  return {
    groq: process.env.GROQ_API_KEY || env.GROQ_API_KEY || '',
    pexels: process.env.PEXELS_API_KEY || env.PEXELS_API_KEY || '',
  };
}

async function editPlan(req, res) {
  const { groq } = editKeys();
  if (!groq) {
    sendJson(res, 400, { error: 'GROQ_API_KEY is not set' });
    return;
  }
  const buf = await readBody(req);
  let body = {};
  try {
    body = JSON.parse(buf.toString('utf8') || '{}');
  } catch {
    sendJson(res, 400, { error: 'Invalid JSON' });
    return;
  }
  const device = String(body.device || 'desktop');
  const laneCount = Math.max(1, Math.min(4, Number(body.laneCount) || 1));
  const positions = overlaysForDevice(device);
  const lines = Array.isArray(body.lines) ? body.lines : [];
  const prompt = [
    'Return JSON {"cues":[...]} with one cue per line, same order.',
    `device: ${device}. laneCount: ${laneCount}. camera is -1 for the split, or a character index.`,
    `effect and overlay.effect must be one of: ${EFFECTS.join(', ')}.`,
    `captionPos must be one of: ${CAPTION_POSITIONS.join(', ')}.`,
    `overlay.kind must be one of: ${OVERLAY_KINDS.join(', ')}.`,
    `overlay.position must be one of: ${positions.join(', ')}.`,
    'overlay.query is a short stock-photo search when kind is image, else "".',
    'caption is the lyric line. Do not add keys that are not listed.',
    JSON.stringify(lines.map((line) => ({
      lineId: line.lineId,
      character: line.character,
      text: line.text,
    }))),
  ].join('\n');
  const models = ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b'];
  let data = {};
  let lastError = 'Groq failed';
  for (const model of models) {
    const resp = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${groq}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        temperature: 0.4,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: 'You plan podcast video edits. Reply with JSON only.' },
          { role: 'user', content: prompt },
        ],
      }),
    });
    data = await resp.json().catch(() => ({}));
    if (resp.ok) break;
    lastError = data?.error?.message || `Groq failed (${resp.status})`;
    const missing = /does not exist|not have access|decommissioned|model_not_found|model .* not found/i.test(lastError);
    if (!missing || model === models[models.length - 1]) {
      sendJson(res, 502, { error: lastError });
      return;
    }
  }
  const content = data?.choices?.[0]?.message?.content || '';
  let parsed = {};
  try {
    const start = content.indexOf('{');
    const end = content.lastIndexOf('}');
    parsed = JSON.parse(start >= 0 ? content.slice(start, end + 1) : content);
  } catch {
    sendJson(res, 502, { error: 'Groq did not return JSON' });
    return;
  }
  const rawCues = Array.isArray(parsed.cues) ? parsed.cues : [];
  const cues = lines.map((line, i) => sanitizeCue(
    { ...(rawCues[i] || {}), lineId: line.lineId, caption: rawCues[i]?.caption || line.text },
    device,
    laneCount
  ));
  sendJson(res, 200, { cues });
}

async function editAssets(url, res) {
  const { pexels } = editKeys();
  if (!pexels) {
    sendJson(res, 400, { error: 'PEXELS_API_KEY is not set' });
    return;
  }
  const query = String(url.searchParams.get('query') || '').trim();
  if (!query) {
    sendJson(res, 400, { error: 'Missing query' });
    return;
  }
  const resp = await fetch(
    `https://api.pexels.com/v1/search?per_page=1&query=${encodeURIComponent(query)}`,
    { headers: { Authorization: pexels } }
  );
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    sendJson(res, 502, { error: data?.error || `Pexels failed (${resp.status})` });
    return;
  }
  const photo = data?.photos?.[0];
  if (!photo) {
    sendJson(res, 404, { error: 'No photo for that search' });
    return;
  }
  sendJson(res, 200, {
    imageUrl: photo.src?.large || photo.src?.medium || '',
    credit: photo.photographer ? `Photo: ${photo.photographer} / Pexels` : 'Pexels',
  });
}

function attach(server) {
  server.middlewares.use(async (req, res, next) => {
    try {
      if (!req.url || !req.url.startsWith('/api/assets')) return next();
      const host = req.headers.host || 'localhost';
      const url = new URL(req.url, `http://${host}`);
      const handled = await handleApi(req, res, url);
      if (!handled) next();
    } catch (err) {
      console.error('[assetsDisk]', err);
      sendJson(res, 500, { error: err.message || String(err) });
    }
  });
}

export function assetsDiskPlugin() {
  return {
    name: 'assets-disk',
    configureServer(server) {
      ensureDirs().catch((e) => console.warn('[assetsDisk] init', e));
      attach(server);
    },
    configurePreviewServer(server) {
      ensureDirs().catch((e) => console.warn('[assetsDisk] init', e));
      attach(server);
    },
  };
}
