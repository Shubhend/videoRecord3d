/**
 * Podcast split: character presets live in public/assets/data/podcast-characters.json
 * so any browser on this server can load them. Scene configurations stay in IndexedDB.
 * Autosave of the working state + last-used ids live in localStorage.
 */
import { fetchData, putData } from './assetsClient.js';
import { normalizeLaneSettings, normalizeScene } from './podcastSplitConfig.js';

const PRESET_FILE = 'podcast-characters';

const DB_NAME = 'podcast_split_db';
const DB_VERSION = 1;
const PRESET_STORE = 'characterPresets';
const SCENE_STORE = 'sceneConfigs';

const AUTOSAVE_KEY = 'podcastSplit_v1_autosave';
const LAST_SCENE_KEY = 'podcastSplit_v1_lastSceneId';
const LAST_PRESET_KEY = 'podcastSplit_v1_lastPresetId';
const API_BASE_KEY = 'podcastSplit_v1_apiBase';

let _dbPromise = null;
function openDB() {
  if (_dbPromise) return _dbPromise;
  _dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(PRESET_STORE)) {
        db.createObjectStore(PRESET_STORE, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(SCENE_STORE)) {
        db.createObjectStore(SCENE_STORE, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return _dbPromise;
}

function reqToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function newId(prefix) {
  return `${prefix}_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
}

function cleanName(name, fallback) {
  const n = typeof name === 'string' ? name.trim().slice(0, 80) : '';
  return n || fallback;
}

/* ---------------------------------------------------------------- presets */

export function normalizePresetRecord(raw) {
  return {
    id: String(raw?.id ?? ''),
    name: cleanName(raw?.name, 'Untitled'),
    settings: normalizeLaneSettings(raw?.settings, 0),
    refBlob: raw?.refBlob instanceof Blob ? raw.refBlob : null,
    createdAt: raw?.createdAt ?? Date.now(),
    updatedAt: raw?.updatedAt ?? Date.now(),
  };
}

function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function encodeRefAudio(blob, name) {
  if (!(blob instanceof Blob) || !blob.size) return null;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  return {
    name: cleanName(name, 'reference.wav'),
    type: blob.type || 'audio/wav',
    base64: bytesToBase64(bytes),
  };
}

function decodeRefAudio(ref) {
  if (!ref?.base64) return null;
  try {
    const binary = atob(ref.base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: ref.type || 'audio/wav' });
  } catch {
    return null;
  }
}

async function readPresetRows() {
  let data = null;
  try {
    data = await fetchData(PRESET_FILE);
  } catch {
    try {
      const res = await fetch(`./assets/data/${PRESET_FILE}.json`, { cache: 'no-store' });
      if (res.ok) data = await res.json();
    } catch {
      data = null;
    }
  }
  return Array.isArray(data?.presets) ? data.presets : [];
}

async function writePresetRows(presets) {
  await putData(PRESET_FILE, { presets });
}

async function listBrowserPresets() {
  try {
    const db = await openDB();
    const store = db.transaction(PRESET_STORE, 'readonly').objectStore(PRESET_STORE);
    const rows = (await reqToPromise(store.getAll())) || [];
    return rows.map(normalizePresetRecord);
  } catch {
    return [];
  }
}

async function hydratePreset(raw) {
  const preset = normalizePresetRecord(raw);
  if (!preset.refBlob) preset.refBlob = decodeRefAudio(raw?.refAudio);
  return preset;
}

async function toDiskPreset(preset, refBlob) {
  const now = Date.now();
  const blob = refBlob instanceof Blob ? refBlob : preset?.refBlob;
  return {
    id: String(preset?.id || newId('char')),
    name: cleanName(preset?.name, 'Untitled'),
    settings: normalizeLaneSettings(preset?.settings, 0),
    refAudio: await encodeRefAudio(blob, preset?.settings?.voice?.refName || preset?.refAudio?.name),
    createdAt: preset?.createdAt ?? now,
    updatedAt: preset?.updatedAt ?? now,
  };
}

export async function listCharacterPresets() {
  try {
    let rows = await readPresetRows();
    if (!rows.length) {
      const local = await listBrowserPresets();
      if (local.length) {
        rows = [];
        for (const preset of local) rows.push(await toDiskPreset(preset, preset.refBlob));
        try {
          await writePresetRows(rows);
        } catch (err) {
          console.warn('[podcast-characters] could not copy browser presets to disk', err);
        }
      }
    }
    const presets = [];
    for (const row of rows) presets.push(await hydratePreset(row));
    return presets.sort((a, b) => a.name.localeCompare(b.name));
  } catch (err) {
    console.warn('[podcast-characters] list failed', err);
    return [];
  }
}

export async function getCharacterPreset(id) {
  if (!id) return null;
  try {
    const row = (await readPresetRows()).find((item) => item.id === id);
    return row ? hydratePreset(row) : null;
  } catch {
    return null;
  }
}

/** Create (no id) or update (id) a character preset on disk. */
export async function saveCharacterPreset({ id, name, settings, refBlob }) {
  const rows = await readPresetRows();
  const existing = id ? rows.find((item) => item.id === id) : null;
  const now = Date.now();
  const record = {
    id: existing?.id ?? newId('char'),
    name: cleanName(name, existing?.name ?? `Character ${new Date(now).toLocaleString()}`),
    settings: normalizeLaneSettings(settings, 0),
    refAudio: await encodeRefAudio(refBlob, settings?.voice?.refName),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  if (!record.refAudio && existing?.refAudio) record.refAudio = existing.refAudio;
  const next = existing
    ? rows.map((item) => (item.id === record.id ? record : item))
    : rows.concat(record);
  await writePresetRows(next);
  setLastPresetId(record.id);
  return hydratePreset(record);
}

export async function deleteCharacterPreset(id) {
  if (!id) return false;
  const rows = await readPresetRows();
  await writePresetRows(rows.filter((item) => item.id !== id));
  if (getLastPresetId() === id) setLastPresetId('');
  return true;
}

/* ----------------------------------------------------------------- scenes */

export function normalizeSceneRecord(raw) {
  const scene = normalizeScene(raw?.scene);
  const refBlobs = Array.from({ length: scene.count }, (_, i) =>
    raw?.refBlobs?.[i] instanceof Blob ? raw.refBlobs[i] : null
  );
  return {
    id: String(raw?.id ?? ''),
    name: cleanName(raw?.name, 'Untitled scene'),
    scene,
    refBlobs,
    createdAt: raw?.createdAt ?? Date.now(),
    updatedAt: raw?.updatedAt ?? Date.now(),
  };
}

export async function listScenes() {
  try {
    const db = await openDB();
    const store = db.transaction(SCENE_STORE, 'readonly').objectStore(SCENE_STORE);
    const rows = (await reqToPromise(store.getAll())) || [];
    return rows.map(normalizeSceneRecord).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

export async function getScene(id) {
  if (!id) return null;
  try {
    const db = await openDB();
    const store = db.transaction(SCENE_STORE, 'readonly').objectStore(SCENE_STORE);
    const row = await reqToPromise(store.get(id));
    return row ? normalizeSceneRecord(row) : null;
  } catch {
    return null;
  }
}

/** Create (no id) or update (id) a scene; also used for rename and duplicate. */
export async function saveScene({ id, name, scene, refBlobs }) {
  const existing = id ? await getScene(id) : null;
  const now = Date.now();
  const record = normalizeSceneRecord({
    id: existing?.id ?? newId('scene'),
    name: cleanName(name, existing?.name ?? `Scene ${new Date(now).toLocaleString()}`),
    scene,
    refBlobs: refBlobs ?? existing?.refBlobs ?? [],
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  });
  const db = await openDB();
  await reqToPromise(db.transaction(SCENE_STORE, 'readwrite').objectStore(SCENE_STORE).put(record));
  setLastSceneId(record.id);
  return record;
}

export async function deleteScene(id) {
  if (!id) return false;
  try {
    const db = await openDB();
    await reqToPromise(db.transaction(SCENE_STORE, 'readwrite').objectStore(SCENE_STORE).delete(id));
    if (getLastSceneId() === id) setLastSceneId('');
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------ JSON export */

/** Scene as portable JSON text. Reference-voice audio is not included. */
export function sceneToJson(name, scene) {
  return JSON.stringify(
    { kind: 'podcastSplitScene', version: 1, name: cleanName(name, 'Scene'), scene: normalizeScene(scene) },
    null,
    2
  );
}

/** Parse exported JSON. Throws a readable Error for invalid files. */
export function sceneFromJson(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('File is not valid JSON');
  }
  if (!data || data.kind !== 'podcastSplitScene' || typeof data.scene !== 'object') {
    throw new Error('File is not a podcast split scene export');
  }
  return { name: cleanName(data.name, 'Imported scene'), scene: normalizeScene(data.scene) };
}

/* ------------------------------------------------------------ localStorage */

function lsGet(key) {
  try {
    return localStorage.getItem(key) || '';
  } catch {
    return '';
  }
}

function lsSet(key, value) {
  try {
    if (value) localStorage.setItem(key, String(value));
    else localStorage.removeItem(key);
  } catch {
    /* ignore */
  }
}

export const getLastSceneId = () => lsGet(LAST_SCENE_KEY);
export const setLastSceneId = (id) => lsSet(LAST_SCENE_KEY, id);
export const getLastPresetId = () => lsGet(LAST_PRESET_KEY);
export const setLastPresetId = (id) => lsSet(LAST_PRESET_KEY, id);
export const getApiBase = () => lsGet(API_BASE_KEY);
export const setApiBase = (url) => lsSet(API_BASE_KEY, url);

export function saveAutosave(scene) {
  try {
    localStorage.setItem(AUTOSAVE_KEY, JSON.stringify(normalizeScene(scene)));
  } catch {
    /* quota or private mode */
  }
}

export function loadAutosave() {
  try {
    const raw = localStorage.getItem(AUTOSAVE_KEY);
    return raw ? normalizeScene(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}
