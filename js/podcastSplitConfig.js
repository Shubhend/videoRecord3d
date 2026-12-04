/**
 * Podcast split: defaults and normalizers for per-character settings and scene configs.
 * Pure functions only (no DOM / storage) so they are easy to test.
 */
import { DEFAULT_PLACEMENT, DEFAULT_BODY_PARTS, PLACEMENT_VERSION } from './faceFollowMindarShared.js';
import { getAppExpressionSensitivities, getFaceTrackingLerp } from './faceFollowAppSettings.js';
import {
  MAX_LANES,
  clampCount,
  clampRect,
  defaultLayoutId,
  isLayoutId,
  layoutCells,
  LAYOUTS,
} from './podcastSplitLayout.js';

export const SCENE_VERSION = 1;
export const FACE_MODEL_FALLBACK_ID = 'face-glb';

/** Softer defaults for cropped podcast panels (face-follow uses posY ≈ -13 for full-frame webcam). */
/** Same placement sliders as face-follow (full range, not scaled for split). */
export const PODCAST_DEFAULT_PLACEMENT = { ...DEFAULT_PLACEMENT };
export const PODCAST_ANCHOR_PLACEMENT = { ...DEFAULT_PLACEMENT };

/**
 * face-follow sliders (posY ≈ -13) are in MindAR face-anchor units.
 * Split-screen overlay maps them to meters in front of the panel camera.
 */
export const HUB_PLACEMENT_UNIT = 0.0075;
export const HUB_OVERLAY_DEPTH = 0.48;
export const PODCAST_VISIBLE_PLACEMENT = {
  ...DEFAULT_PLACEMENT,
  posX: 0,
  posY: -10,
  posZ: 0,
  scaleMul: 1.1,
};

export const DEFAULT_REF_AUDIO_URL = 'https://video.lovetoreads.com/clone_audio.wav?dfgdfgdg';

export const DEFAULT_VOICE = Object.freeze({
  prompt: '',
  cfg: 2,
  normalize: false,
  denoise: false,
  /** Voice cloning: uploaded file (IndexedDB preset) or {@link DEFAULT_REF_AUDIO_URL}. */
  cloneEnabled: true,
  usePromptText: false,
  promptText: '',
  refName: '',
  refAudioUrl: DEFAULT_REF_AUDIO_URL,
});

/**
 * How the tracked face pose is applied to the model (per character).
 * The view is mirrored as a whole; these stay off unless a saved scene turns them on.
 */
export const DEFAULT_TRACKING = Object.freeze({
  /** Face moves left in the video -> model moves left (turn on if reversed). */
  invertX: false,
  invertY: false,
  /** Head turn left/right (yaw). */
  invertYaw: false,
  /** Head nod up/down (pitch). */
  invertPitch: false,
  /** Head tilt (roll). */
  invertRoll: false,
  /** Multiplies sideways / vertical movement (1 = same as face-follow). */
  moveGain: 1,
  /** Multiplies head rotation (1 = same as face-follow). Only used when {@link followRotation} is on. */
  rotGain: 1,
  /**
   * Off: the model stays upright (Manual-mode orientation) and only slides to the face.
   * The tracker's own rotation can flip the model out of sight, so this stays off until turned on.
   */
  followRotation: false,
  /** 0 = raw tracking; higher = smoother but laggier. */
  smoothing: 0,
});

export const DEFAULT_FACE = Object.freeze({
  /** false = follow the Settings page values. */
  override: false,
  expressions: 1,
  eyes: 1,
  mouth: 1,
  audioLipSync: 1.8,
  smoothing: 0.22,
  enabledExpressions: true,
  enabledEyes: true,
  enabledMouth: true,
  enabledAudioLipSync: true,
});

function num(v, fallback, min = -Infinity, max = Infinity) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function bool(v, fallback) {
  return typeof v === 'boolean' ? v : fallback;
}

function str(v, fallback = '', max = 4000) {
  return typeof v === 'string' ? v.slice(0, max) : fallback;
}

export function defaultLaneLabel(index) {
  return `Character ${index + 1}`;
}

export function normalizePlacement(raw) {
  const p = { ...DEFAULT_PLACEMENT, ...(raw && typeof raw === 'object' ? raw : {}) };
  for (const key of Object.keys(DEFAULT_PLACEMENT)) {
    if (key === 'version') continue;
    p[key] = num(p[key], DEFAULT_PLACEMENT[key], -1000, 1000);
  }
  p.version = PLACEMENT_VERSION;
  return p;
}

export function normalizeBodyParts(raw) {
  const out = { ...DEFAULT_BODY_PARTS };
  for (const key of Object.keys(DEFAULT_BODY_PARTS)) {
    out[key] = bool(raw?.[key], DEFAULT_BODY_PARTS[key]);
  }
  return out;
}

export function normalizeFace(raw) {
  const d = DEFAULT_FACE;
  return {
    override: bool(raw?.override, d.override),
    expressions: num(raw?.expressions, d.expressions, 0, 5),
    eyes: num(raw?.eyes, d.eyes, 0, 5),
    mouth: num(raw?.mouth, d.mouth, 0, 5),
    audioLipSync: num(raw?.audioLipSync, d.audioLipSync, 0, 5),
    smoothing: num(raw?.smoothing, d.smoothing, 0, 1),
    enabledExpressions: bool(raw?.enabledExpressions, d.enabledExpressions),
    enabledEyes: bool(raw?.enabledEyes, d.enabledEyes),
    enabledMouth: bool(raw?.enabledMouth, d.enabledMouth),
    enabledAudioLipSync: bool(raw?.enabledAudioLipSync, d.enabledAudioLipSync),
  };
}

export function normalizeTracking(raw) {
  const d = DEFAULT_TRACKING;
  return {
    invertX: bool(raw?.invertX, d.invertX),
    invertY: bool(raw?.invertY, d.invertY),
    invertYaw: bool(raw?.invertYaw, d.invertYaw),
    invertPitch: bool(raw?.invertPitch, d.invertPitch),
    invertRoll: bool(raw?.invertRoll, d.invertRoll),
    moveGain: num(raw?.moveGain, d.moveGain, 0, 4),
    rotGain: num(raw?.rotGain, d.rotGain, 0, 3),
    followRotation: bool(raw?.followRotation, d.followRotation),
    smoothing: num(raw?.smoothing, d.smoothing, 0, 0.95),
  };
}

export function normalizeVoice(raw) {
  const d = DEFAULT_VOICE;
  const refAudioUrl = str(raw?.refAudioUrl, d.refAudioUrl, 2048);
  const hasLocalRef = typeof raw?.refName === 'string' && raw.refName.trim().length > 0;
  const hasRef = !!refAudioUrl.trim() || hasLocalRef;
  const cloneDefault =
    typeof raw?.cloneEnabled === 'boolean'
      ? raw.cloneEnabled
      : hasRef
        ? true
        : d.cloneEnabled;
  let cloneEnabled =
    typeof raw?.cloneEnabled === 'boolean' ? raw.cloneEnabled : cloneDefault;
  /** Reference URL or uploaded ref name present => always clone (avoids stale `false` from old saves / clear file). */
  if (hasRef) cloneEnabled = true;
  return {
    prompt: str(raw?.prompt, d.prompt, 1000),
    cfg: num(raw?.cfg, d.cfg, 0.5, 5),
    normalize: bool(raw?.normalize, d.normalize),
    denoise: bool(raw?.denoise, d.denoise),
    cloneEnabled,
    usePromptText: bool(raw?.usePromptText, d.usePromptText),
    promptText: str(raw?.promptText, d.promptText, 2000),
    refName: str(raw?.refName, d.refName, 200),
    refAudioUrl,
  };
}

/** Everything saved per character (a character preset has the same shape). */
export function normalizeLaneSettings(raw, index = 0) {
  return {
    label: str(raw?.label, defaultLaneLabel(index), 60) || defaultLaneLabel(index),
    /** Model is parented to the tracked face (moves and rotates with the head), like face-follow. */
    followFace: bool(raw?.followFace, true),
    modelId: typeof raw?.modelId === 'string' && raw.modelId ? raw.modelId : FACE_MODEL_FALLBACK_ID,
    modelName: typeof raw?.modelName === 'string' ? raw.modelName : '',
    placement: normalizePlacement(raw?.placement),
    bodyParts: normalizeBodyParts(raw?.bodyParts),
    face: normalizeFace(raw?.face),
    tracking: normalizeTracking(raw?.tracking),
    voice: normalizeVoice(raw?.voice),
  };
}

export function normalizeLine(raw, laneCount = MAX_LANES) {
  const lane = Math.round(num(raw?.lane, 0, 0, Math.max(0, laneCount - 1)));
  return {
    id: str(raw?.id, '', 80) || newLineId(),
    lane,
    text: str(raw?.text, '', 4000),
  };
}

let _lineSeq = 0;
export function newLineId() {
  _lineSeq += 1;
  return `line_${Date.now().toString(36)}_${_lineSeq}`;
}

/** Whole-page configuration (no audio blobs, no video file). */
export function normalizeScene(raw) {
  const count = clampCount(raw?.count ?? 2);
  const layoutId =
    isLayoutId(raw?.layoutId) && LAYOUTS[raw.layoutId].count === count
      ? raw.layoutId
      : defaultLayoutId(count);
  const base = layoutCells(layoutId);
  const rects = base.map((fallback, i) => {
    const r = raw?.rects?.[i];
    return r && typeof r === 'object'
      ? clampRect({ x: r.x ?? fallback.x, y: r.y ?? fallback.y, w: r.w ?? fallback.w, h: r.h ?? fallback.h })
      : fallback;
  });
  const lanes = Array.from({ length: count }, (_, i) =>
    normalizeLaneSettings(raw?.lanes?.[i], i)
  );
  const lines = (Array.isArray(raw?.lines) ? raw.lines : []).map((l) => normalizeLine(l, count));
  return {
    version: SCENE_VERSION,
    count,
    layoutId,
    mirror: bool(raw?.mirror, false),
    /** No face tracking: models are plain overlays placed by hand. */
    manualMode: bool(raw?.manualMode, false),
    loopVideo: bool(raw?.loopVideo, true),
    playVideo: bool(raw?.playVideo, true),
    gapSec: num(raw?.gapSec, 0.4, 0, 10),
    apiBase: str(raw?.apiBase, '', 300),
    videoName: str(raw?.videoName, '', 200),
    rects,
    lanes,
    lines,
  };
}

/**
 * Same shape as getAppExpressionSensitivities(), but from a character's own values
 * when `face.override` is on.
 */
export function laneSensitivities(face) {
  if (!face?.override) return getAppExpressionSensitivities();
  const mouth = Number(face.mouth) || 1;
  const audioBoost = face.enabledAudioLipSync ? Number(face.audioLipSync) || 1.8 : 1;
  return {
    faceIntensity: Number(face.expressions) || 1,
    eyesIntensity: Number(face.eyes) || 1,
    mouthIntensity: mouth,
    audioLipSyncMultiplier: audioBoost * mouth,
    expressionsEnabled: face.enabledExpressions !== false,
    eyesEnabled: face.enabledEyes !== false,
    mouthEnabled: face.enabledMouth !== false,
    audioLipSyncEnabled: face.enabledAudioLipSync !== false,
  };
}

/** Higher = snappier tracking; mirrors getFaceTrackingLerp() mapping. */
export function laneTrackingLerp(face) {
  if (!face?.override) return getFaceTrackingLerp();
  const s = Number.isFinite(Number(face.smoothing)) ? Number(face.smoothing) : 0.22;
  return Math.max(0.62, Math.min(0.92, 1 - s * 0.55));
}

/** Set a value on a dotted path ("placement.posX"). Returns false for unsafe/unknown keys. */
export function setByPath(obj, path, value) {
  const keys = String(path).split('.');
  if (keys.some((k) => k === '__proto__' || k === 'constructor' || k === 'prototype')) return false;
  let cur = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    if (!cur || typeof cur[keys[i]] !== 'object') return false;
    cur = cur[keys[i]];
  }
  const last = keys[keys.length - 1];
  if (!cur || !(last in cur)) return false;
  cur[last] = value;
  return true;
}

export function getByPath(obj, path) {
  let cur = obj;
  for (const k of String(path).split('.')) {
    if (cur == null) return undefined;
    cur = cur[k];
  }
  return cur;
}
