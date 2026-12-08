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
  'podcast-characters',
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
  for (const name of ['settings', 'presets', 'background', 'cameras', 'selection', 'record', 'podcast-characters']) {
    const p = path.join(DATA_DIR, `${name}.json`);
    if (!fs.existsSync(p)) {
      const empty =
        name === 'presets'
          ? { presets: [], lastPresetId: '' }
          : name === 'podcast-characters'
            ? { presets: [] }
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

  if (pathname === '/api/assets/remote' && req.method === 'GET') {
    let target;
    try {
      target = new URL(String(url.searchParams.get('url') || ''));
    } catch {
      sendJson(res, 400, { error: 'Invalid remote URL' });
      return true;
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      sendJson(res, 400, { error: 'Remote URL must be http or https' });
      return true;
    }
    const resp = await fetch(target.href);
    if (!resp.ok) {
      sendJson(res, 502, { error: `Remote file failed (${resp.status})` });
      return true;
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    res.statusCode = 200;
    res.setHeader('Content-Type', resp.headers.get('content-type') || 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-store');
    res.end(buf);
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
    const chunkRaw = url.searchParams.get('chunk');
    const chunk = chunkRaw == null || chunkRaw === '' ? null : Number(chunkRaw);
    const done = chunk == null || url.searchParams.get('done') === '1';
    const buf = await readBody(req);
    if (!buf.length && chunk == null) {
      sendJson(res, 400, { error: 'Empty recording' });
      return true;
    }
    await fsp.mkdir(path.dirname(target.file), { recursive: true });
    const partial = `${target.file}.partial`;
    if (chunk == null || chunk === 0) await fsp.writeFile(partial, buf);
    else await fsp.appendFile(partial, buf);
    if (!done) {
      sendJson(res, 200, { ok: true, chunk });
      return true;
    }
    await fsp.rename(partial, target.file);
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

const PHOTO_STOP = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'to', 'of', 'in', 'on', 'for', 'with', 'that', 'this', 'it',
  'is', 'are', 'was', 'were', 'be', 'been', 'i', 'you', 'we', 'they', 'he', 'she', 'my', 'your', 'me',
  'so', 'just', 'like', 'yeah', 'okay', 'ok', 'uh', 'um', 'hey', 'hi', 'hello', 'not', 'have', 'had',
  'what', 'when', 'where', 'who', 'why', 'how', 'its', 'im', 'dont', 'did', 'do', 'can', 'will',
]);

function lyricKeyword(text) {
  const words = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((word) => word.length > 2 && !PHOTO_STOP.has(word));
  if (words.length >= 2) return words.slice(0, 3).join(' ');
  if (words.length === 1) return `${words[0]} scene`;
  return '';
}

function clearPhoto(cue) {
  cue.overlay.kind = 'none';
  cue.overlay.query = '';
  cue.overlay.imageUrl = '';
  cue.overlay.credit = '';
}

function isFillerLine(text) {
  const t = String(text || '').trim().toLowerCase();
  return t.length < 8 || /^(hi|hey|hello|welcome|yeah|yes|no|okay|ok|thanks|thank you|right|sure|wow|hmm+)[.!?\s]*$/.test(t);
}

function moodEffect(text) {
  const t = String(text || '').toLowerCase();
  if (/fire|sun|gold|warm|love|heart|burn|kiss/.test(t)) return 'warm';
  if (/night|cold|rain|blue|moon|winter|storm|ocean/.test(t)) return 'cool';
  if (/sad|quiet|cry|miss|dark|sorry|alone|gone/.test(t)) return 'dim';
  if (/wait|look|shock|sudden|bang|scream|no!|what\?/.test(t)) return 'flash';
  if (/remember|memory|old|film|past|used to|yesterday/.test(t)) return 'grain';
  if (/secret|whisper|close|listen|promise|softly/.test(t)) return 'vignette';
  if (/now|this is|important|need you|listen to me|look at me/.test(t)) return 'zoom';
  return '';
}

function readModelText(message) {
  const chunks = [];
  const content = message?.content;
  if (typeof content === 'string') chunks.push(content);
  else if (Array.isArray(content)) chunks.push(content.map((part) => part?.text || part?.content || '').join(''));
  if (typeof message?.reasoning === 'string') chunks.push(message.reasoning);
  const withCues = chunks.find((text) => text.includes('"cues"'));
  return withCues || chunks.find((text) => text.includes('{')) || '';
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

  if (!lines.length) {
    sendJson(res, 200, { cues: [] });
    return;
  }

  const opt = body.options && typeof body.options === 'object'
    ? body.options
    : {};

  const useCaptions = opt.captions !== false;
  const useAssets = opt.assets !== false;
  const useVideoEffects = opt.videoEffects !== false;
  const useCamera = opt.camera !== false;

  // Normalize speaker lanes.
  const getLane = (line, i) => {
    const value = Number(line.lane);

    return Number.isInteger(value) && value >= 0 && value < laneCount
      ? value
      : i % laneCount;
  };

  // Build AI prompt.
  const prompt = [
    'You are an expert podcast video editor. Make the cut visually rich and attractive. The host stays visible, and the words drive the pictures.',
    'Return exactly one valid JSON object: {"cues":[...]}. No explanations or Markdown.',
    'Generate exactly one cue per input line, in original order. Copy lineId exactly.',
    `Device: ${device}. Available speaker lanes: 0 to ${laneCount - 1}. Each line contains its speaker lane.`,
    useCamera
      ? 'Camera: Use the speaker lane so that person fills the frame. Use -1 only when the line is clearly to everyone.'
      : 'Camera: Always use -1.',
    useCaptions
      ? 'Caption: a short lower-third, 4 to 8 words, sentence case, no quotes. captionPos is bottom-center. If the photo is on the bottom, use top-center so the words never sit on the photo.'
      : 'Caption: Always return an empty string.',
    useVideoEffects
      ? `Effect: one of ${EFFECTS.join(', ')}. Give most lines a look. none only for a one-word filler (yeah, okay, hi). warm = sun, fire, love, energy. cool = night, rain, tech, calm. dim = sad or serious. flash = a hit or a reveal. zoom = the important phrase. vignette = focus on the host. grain = memory or story. Change the effect as the mood changes. Do not use the same effect on three lines in a row.`
      : 'Effect: Always none.',
    useAssets
      ? 'Images: Most spoken lines get a photo. Skip only a short greeting or filler. Turn the line into a photograph: a place, object, weather, crowd, or the picture the feeling looks like. Query is 2-4 Pexels words, specific and attractive, not the whole sentence. Good: "neon city night", "rain on cafe window", "concert crowd lights".'
      : 'Images: Always use kind none and query empty.',
    useAssets
      ? `Image position must be one of: ${['top-half', 'bottom-half', 'left-half', 'right-half', 'pip', 'corner-br', 'corner-bl', 'mini-right', 'mini-left', 'top-banner', 'bottom-banner'].filter((id) => positions.includes(id)).join(', ') || 'pip'}. Vary the position every line. Never use background or full. On a phone, top-half sits above the host and bottom-half sits below, so the person is not covered. Desktop must not use a half-frame.`
      : '',
    `captionPos must be one of: ${CAPTION_POSITIONS.join(', ')}.`,
    `overlay.kind must be one of: ${OVERLAY_KINDS.join(', ')}.`,
    'Every overlay must contain kind, query and position.',
    'When kind is none, query must be empty.',
    'overlay.effect must be none unless kind is effect.',
    'Examples: "The city was on fire that night" -> image, query "city fire night", position a half or a corner, effect warm. "I miss how quiet it was" -> image, query "empty street dusk", effect dim. "Yeah." -> kind none, effect none.',
    'Respect every feature switch. Never activate disabled features or invent unsupported values.',
    'Validate cue count, IDs, order, camera, captions, effects, image frequency and JSON before responding.',
    'Hosts stay visible. Photos are large enough to feel like a cut, never a full-screen wallpaper.',
    JSON.stringify(lines.map((line, i) => ({
      lineId: line.lineId,
      lane: getLane(line, i),
      character: line.character,
      text: line.text,
    }))),
  ].filter(Boolean).join('\n');

  // Groq models with fallback.
  const models = [
    'openai/gpt-oss-120b',
  ];

  let data = {};
  let lastError = 'Groq failed';

  for (const model of models) {
    const resp = await fetch(
      'https://api.groq.com/openai/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${groq}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          temperature: 0.4,
          max_completion_tokens: 8192,
          reasoning_effort: 'low',
          response_format: { type: 'json_object' },
          messages: [
            {
              role: 'system',
              content: [
                'You are a podcast video editor who makes attractive, visual cuts.',
                'Return exactly one JSON object: {"cues":[...]}. No explanations.',
                'Create exactly one cue per input line. Preserve order and exact lineId.',
                'Camera: Use the speaker lane. Use -1 only when the line is to everyone.',
                'Caption: a short lower-third, 4 to 8 words. Never place the words on the photo.',
                'Effect: Give most lines a look from the allowed list. none only for one-word filler. Change the look as the mood changes.',
                'Images: Most lines get a photo. Skip only hi, yeah, okay, and thanks.',
                'Turn each line into 2-4 Pexels words: a place, object, weather, or the picture the feeling looks like.',
                'Vary the position. Use a half-frame, banner, corner, or pip. Never background and never full, so the host stays visible.',
                'Do not leave the video flat or full with empty overlays.',
              ].join('\n'),
            },
            {
              role: 'user',
              content: prompt,
            },
          ],
        }),
      }
    );


    console.log("prompt", prompt);

    data = await resp.json().catch(() => ({}));

    console.log(JSON.stringify(data, null, 2));

    if (resp.ok) break;

    lastError = data?.error?.message || `Groq failed (${resp.status})`;

    const missing =
      /does not exist|not have access|decommissioned|model_not_found|model .* not found/i.test(lastError);

    if (!missing || model === models[models.length - 1]) {
      sendJson(res, 502, { error: lastError });
      return;
    }
  }

  // Parse AI response.
  const content = readModelText(data?.choices?.[0]?.message);

  let parsed = {};

  try {
    const start = content.indexOf('{');
    const end = content.lastIndexOf('}');

    if (start < 0 || end < start) {
      throw new Error('Missing JSON object');
    }

    parsed = JSON.parse(content.slice(start, end + 1));
  } catch {
    sendJson(res, 502, { error: 'Groq did not return valid JSON' });
    return;
  }

  if (!Array.isArray(parsed.cues)) {
    sendJson(res, 502, { error: 'Groq response is missing cues array' });
    return;
  }

  const rawCues = parsed.cues;

  const byId = new Map(
    rawCues
      .filter(cue => cue?.lineId !== undefined && cue?.lineId !== null)
      .map(cue => [String(cue.lineId), cue])
  );

  const kindAlias = {
    photo: 'image',
    asset: 'image',
    pexels: 'image',
    picture: 'image',
    stock: 'image',
  };

  // Match cues to original input lines.
  const cues = lines.map((line, i) => {
    const matchingCue = byId.get(String(line.lineId));

    const positionalCue = rawCues[i];

    const raw = matchingCue ||
      (
        positionalCue?.lineId == null ||
        String(positionalCue.lineId) === String(line.lineId)
          ? positionalCue || {}
          : {}
      );

    const lane = getLane(line, i);

    // Camera validation.
    let rawCamera = raw.camera;

    if (
      typeof rawCamera === 'string' &&
      /split|both|all|keep/i.test(rawCamera)
    ) {
      rawCamera = -1;
    }

    const cameraNumber = Number(rawCamera);

    const validCamera =
      rawCamera === -1 ||
      rawCamera === '-1' ||
      (
        Number.isInteger(cameraNumber) &&
        cameraNumber >= 0 &&
        cameraNumber < laneCount
      );

    const camera = validCamera
      ? cameraNumber
      : lane;

    // Overlay normalization.
    const kindRaw = String(
      raw?.overlay?.kind || raw?.kind || ''
    ).trim().toLowerCase();

    const query = String(
      raw?.overlay?.query ||
      raw?.keyword ||
      raw?.query ||
      ''
    ).trim();

    const cue = sanitizeCue(
      {
        ...raw,
        lineId: line.lineId,
        camera,
        caption: useCaptions
          ? (raw?.caption || line.text || '')
          : '',
        effect: String(raw?.effect || 'none').toLowerCase(),
        overlay: {
          ...(raw.overlay || {}),
          kind: kindAlias[kindRaw] || kindRaw,
          query,
        },
      },
      device,
      laneCount
    );

    // Enforce feature switches.
    if (!useCaptions) {
      cue.caption = '';
    }

    if (!useCamera) {
      cue.camera = -1;
    } else {
      // Preserve shared camera assignment.
      cue.camera = validCamera ? camera : lane;
    }

    if (!useVideoEffects) {
      cue.effect = 'none';
      if (cue.overlay.kind === 'effect') cue.overlay.kind = 'none';
      cue.overlay.effect = 'none';
    } else if (!isFillerLine(line.text)) {
      const mood = moodEffect(line.text);
      if (cue.effect === 'none') cue.effect = mood || ['vignette', 'warm', 'cool', 'dim'][i % 4];
    }

    if (!useAssets || isFillerLine(line.text)) {
      clearPhoto(cue);
    } else if (cue.overlay.kind !== 'image' || !cue.overlay.query) {
      const query = lyricKeyword(line.text);
      if (query) {
        cue.overlay.kind = 'image';
        cue.overlay.query = query;
      }
    }

    if (cue.overlay.kind !== 'image') cue.overlay.query = '';

    return cue;
  });

  // Enforce image placement and frequency.
  const big = new Set(['background', 'full']);
  const accents = [
    'top-half', 'bottom-half', 'left-half', 'right-half',
    'pip', 'corner-br', 'corner-bl', 'mini-right', 'mini-left',
    'top-banner', 'bottom-banner', 'corner-tr', 'corner-tl',
  ].filter((id) => positions.includes(id));
  const slots = accents.length ? accents : positions.filter((id) => !big.has(id));
  let slot = 0;
  let lastEffect = '';
  let effectRun = 0;
  cues.forEach((cue) => {
    if (useVideoEffects && cue.effect !== 'none') {
      if (cue.effect === lastEffect) effectRun += 1;
      else effectRun = 1;
      if (effectRun >= 3) {
        const next = ['vignette', 'warm', 'cool', 'zoom', 'grain'].find((id) => id !== cue.effect);
        if (next) cue.effect = next;
        effectRun = 1;
      }
      lastEffect = cue.effect;
    } else {
      lastEffect = '';
      effectRun = 0;
    }
    if (cue.overlay.kind !== 'image') {
      if (useCaptions && cue.caption) cue.captionPos = 'bottom-center';
      return;
    }
    cue.overlay.position = slots[slot % Math.max(1, slots.length)] || 'pip';
    slot += 1;
    if (useCaptions && cue.caption) {
      const onBottom = ['bottom-half', 'bottom-banner', 'corner-bl', 'corner-br', 'pip'].includes(cue.overlay.position);
      cue.captionPos = onBottom ? 'top-center' : 'bottom-center';
    }
  });

  // Final camera enforcement.
  cues.forEach((cue, i) => {
    if (!useCamera) {
      cue.camera = -1;
      return;
    }

    const camera = Number(cue.camera);

    if (
      camera !== -1 &&
      (!Number.isInteger(camera) ||
        camera < 0 ||
        camera >= laneCount)
    ) {
      cue.camera = getLane(lines[i], i);
    }
  });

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
  const orientation = ['landscape', 'portrait', 'square'].includes(url.searchParams.get('orientation') || '')
    ? url.searchParams.get('orientation')
    : '';
  const load = async (orient) => {
    const qs = new URLSearchParams({ query, per_page: '8' });
    if (orient) qs.set('orientation', orient);
    const resp = await fetch(`https://api.pexels.com/v1/search?${qs}`, { headers: { Authorization: pexels } });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const message = data?.error || data?.message || `Pexels failed (${resp.status})`;
      return { error: typeof message === 'string' ? message : `Pexels failed (${resp.status})`, photos: [] };
    }
    return { photos: Array.isArray(data?.photos) ? data.photos : [], error: '' };
  };
  let found = await load(orientation);
  if (found.error) {
    sendJson(res, 502, { error: found.error });
    return;
  }
  if (!found.photos.length && orientation) found = await load('');
  const photos = found.photos;
  const words = query.toLowerCase().split(/\s+/).filter((word) => word.length > 2);
  const hasType = (item) => /\b(text|typography|lettering|quote|wording|caption|headline|title)\b/i.test(String(item?.alt || ''));
  const pool = photos.some((item) => !hasType(item)) ? photos.filter((item) => !hasType(item)) : photos;
  let photo = pool[0] || null;
  let best = -1;
  pool.forEach((item) => {
    const alt = String(item?.alt || '').toLowerCase();
    const score = words.reduce((n, word) => n + (alt.includes(word) ? 1 : 0), 0);
    if (score > best) {
      best = score;
      photo = item;
    }
  });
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
