/**
 * Podcast split: saved character presets and scene configurations.
 * Own IndexedDB (separate from the shared `edge_ai_models` DB) so no schema bump is needed there.
 * Autosave of the working state + last-used ids live in localStorage.
 */
import { normalizeLaneSettings, normalizeScene } from './podcastSplitConfig.js';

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

export async function listCharacterPresets() {
  try {
    const db = await openDB();
    const store = db.transaction(PRESET_STORE, 'readonly').objectStore(PRESET_STORE);
    const rows = (await reqToPromise(store.getAll())) || [];
    return rows.map(normalizePresetRecord).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

export async function getCharacterPreset(id) {
  if (!id) return null;
  try {
    const db = await openDB();
    const store = db.transaction(PRESET_STORE, 'readonly').objectStore(PRESET_STORE);
    const row = await reqToPromise(store.get(id));
    return row ? normalizePresetRecord(row) : null;
  } catch {
    return null;
  }
}

/** Create (no id) or update (id) a character preset. */
export async function saveCharacterPreset({ id, name, settings, refBlob }) {
  const existing = id ? await getCharacterPreset(id) : null;
  const now = Date.now();
  const record = normalizePresetRecord({
    id: existing?.id ?? newId('char'),
    name: cleanName(name, existing?.name ?? `Character ${new Date(now).toLocaleString()}`),
    settings,
    refBlob: refBlob ?? null,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  });
  const db = await openDB();
  await reqToPromise(db.transaction(PRESET_STORE, 'readwrite').objectStore(PRESET_STORE).put(record));
  setLastPresetId(record.id);
  return record;
}

export async function deleteCharacterPreset(id) {
  if (!id) return false;
  try {
    const db = await openDB();
    await reqToPromise(db.transaction(PRESET_STORE, 'readwrite').objectStore(PRESET_STORE).delete(id));
    if (getLastPresetId() === id) setLastPresetId('');
    return true;
  } catch {
    return false;
  }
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
