/**
 * Podcast split page: one uploaded video per character (1..4), face tracking + a 3D model on
 * each video, speech in batches of three (VoxCPM), then merge the panels into one video.
 */
import { listModels } from './faceFollowModelStore.js';
import { PodcastLane } from './podcastSplitLane.js';
import {
  LAYOUTS,
  clampCount,
  defaultLayoutId,
  isLayoutId,
  layoutIdsForCount,
  layoutRects,
} from './podcastSplitLayout.js';
import {
  DEFAULT_REF_AUDIO_URL,
  DEFAULT_TRACKING,
  getByPath,
  newLineId,
  normalizeLaneSettings,
  normalizeScene,
  PODCAST_DEFAULT_PLACEMENT,
  PODCAST_VISIBLE_PLACEMENT,
  setByPath,
} from './podcastSplitConfig.js';
import {
  CAPTION_POSITIONS,
  EDIT_DEVICES,
  EFFECTS,
  OVERLAY_KINDS,
  deviceSize,
  overlaysForDevice,
  paintEditOverlays,
  presentCue,
  resolveEditDevice,
  sanitizeCue,
  syncCues,
} from './podcastSplitEditCatalog.js';
import {
  deleteCharacterPreset,
  deleteScene,
  getCharacterPreset,
  getLastPresetId,
  getLastSceneId,
  getScene,
  listCharacterPresets,
  listScenes,
  loadAutosave,
  saveAutosave,
  saveCharacterPreset,
  saveScene,
  sceneFromJson,
  sceneToJson,
  setApiBase,
  getApiBase,
} from './podcastSplitStore.js';
import {
  buildVoxCpmPayload,
  generateSpeech,
  prepareReferenceFileData,
  resolveTtsBase,
} from './podcastSplitTts.js';
import { PodcastStageRecorder } from './podcastSplitExport.js';

const $ = (id) => document.getElementById(id);
const LANE_COLORS = ['#60a5fa', '#f472b6', '#fbbf24', '#34d399'];

const stageWrap = $('stage-wrap');
const stageEl = $('stage');
const stageEmpty = $('stage-empty');
const statusEl = $('status');
const hudEl = $('hud');
const lanesEl = $('lanes');
const linesEl = $('lines');
const laneVideoBin = $('lane-video-bin');
const laneVideoPark = $('lane-video-park');
/** Which character's upload, preview, and mirror are on screen. */
let activeVideoLane = 0;
/** Full frame of each character's own video. Panels are arranged by layout, not cropped from one clip. */
const FULL_FRAME = { x: 0, y: 0, w: 1, h: 1 };
let jobLogging = false;

function jobLog(...parts) {
  const message = parts.map((part) => (typeof part === 'string' ? part : JSON.stringify(part))).join(' ');
  console.log('[podcast-job]', message);
}

jobLog('script loaded', location.href);

/* ------------------------------------------------------------------ state */

let scene = normalizeScene(loadAutosave() ?? {});
if (!scene.apiBase) scene.apiBase = getApiBase();

/** Reference-voice audio per character (index = character). */
let refBlobs = [];
/** Runtime lane views: { lane, cellEl, viewEl, cardEl }. */
let laneViews = [];
/** Dialogue lines with runtime fields (status, blob, duration, error). */
let lines = scene.lines.map(toRuntimeLine);
let models = [];
/** Per character: { video, url, name }. The element stays alive across stage rebuilds. */
let laneSources = [];
let tracking = false;
let timeoutSec = 420;

let genAbort = null;
const play = { running: false, paused: false, cancel: false, pos: 0, jump: null, laneIndex: -1 };

/* ---------------------------------------------------------------- helpers */

function esc(text) {
  return String(text ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function laneColor(i) {
  return LANE_COLORS[i % LANE_COLORS.length];
}

function laneLabel(i) {
  return scene.lanes[i]?.label || `Character ${i + 1}`;
}

function toRuntimeLine(l) {
  return {
    id: l.id || newLineId(),
    lane: l.lane,
    text: l.text,
    status: 'pending',
    blob: null,
    duration: 0,
    error: '',
    refNote: '',
    queueHint: '',
  };
}

function setStatus(title, text = '', kind = 'warn') {
  statusEl.className = `panel ${kind}`;
  statusEl.innerHTML = `<strong>${esc(title)}</strong> ${esc(text)}`;
}

function setHud(text) {
  hudEl.textContent = text;
}

function laneVideoEl(i) {
  return laneSources[i]?.video ?? null;
}

function laneVideoReady(i) {
  const video = laneVideoEl(i);
  return !!video && video.videoWidth > 0 && video.readyState >= 2;
}

function anyVideoReady() {
  for (let i = 0; i < scene.count; i++) if (laneVideoReady(i)) return true;
  return false;
}

function allVideosReady() {
  if (!scene.count) return false;
  for (let i = 0; i < scene.count; i++) if (!laneVideoReady(i)) return false;
  return true;
}

function eachReadyVideo(fn) {
  for (let i = 0; i < scene.count; i++) {
    const video = laneVideoEl(i);
    if (video?.videoWidth) fn(video, i);
  }
}

function ensureLaneSource(i) {
  if (!laneSources[i]) {
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.loop = scene.loopVideo;
    video.setAttribute('playsinline', '');
    video.addEventListener('play', updateStageControls);
    video.addEventListener('pause', updateStageControls);
    laneSources[i] = { video, url: '', name: '' };
  }
  laneSources[i].video.loop = scene.loopVideo;
  return laneSources[i];
}

function trimLaneSources(count) {
  while (laneSources.length > count) {
    const extra = laneSources.pop();
    if (extra?.url) URL.revokeObjectURL(extra.url);
    extra?.video?.remove();
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatSeconds(s) {
  return `${(Number(s) || 0).toFixed(1)}s`;
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function safeFileName(name, fallback) {
  return String(name || fallback).replace(/[^\w\-. ]+/g, '_').slice(0, 60) || fallback;
}

function snapshot() {
  return normalizeScene({
    ...scene,
    // Manual mode is a per-session switch: never reopen a saved scene with face tracking silently off.
    manualMode: false,
    lines: lines.map((l) => ({ id: l.id, lane: l.lane, text: l.text })),
  });
}

let autosaveTimer = null;
function scheduleAutosave() {
  clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(() => {
    saveAutosave(snapshot());
    setApiBase(scene.apiBase);
  }, 400);
}

/* ------------------------------------------------------------- per-lane video */

function updateVideoHint() {
  const hint = $('video-hint');
  if (!hint) return;
  const parts = [];
  for (let i = 0; i < scene.count; i++) {
    const video = laneVideoEl(i);
    const saved = scene.lanes[i]?.videoName || '';
    if (video?.videoWidth) {
      parts.push(`${laneLabel(i)}: ${saved || 'video'} ${video.videoWidth}x${video.videoHeight}`);
    } else if (saved) {
      parts.push(`${laneLabel(i)}: re-upload "${saved}"`);
    } else {
      parts.push(`${laneLabel(i)}: no video`);
    }
  }
  hint.textContent = parts.length
    ? `Selected: ${parts[activeVideoLane] || laneLabel(activeVideoLane)}. ${parts.join(' · ')}`
    : 'Choose a character, then upload its video.';
}

function videoChoiceLabel(i) {
  const saved = scene.lanes[i]?.videoName || '';
  if (laneVideoReady(i) && saved) return `${laneLabel(i)} · ${saved}`;
  if (saved) return `${laneLabel(i)} · re-upload`;
  return laneLabel(i);
}

function fillVideoCharacterSelect() {
  const select = $('sel-video-character');
  if (!select) return;
  if (activeVideoLane >= scene.count) activeVideoLane = Math.max(0, scene.count - 1);
  select.innerHTML = '';
  for (let i = 0; i < scene.count; i++) {
    const opt = document.createElement('option');
    opt.value = String(i);
    opt.textContent = videoChoiceLabel(i);
    select.appendChild(opt);
  }
  select.value = String(activeVideoLane);
}

function mountLaneVideoRows() {
  if (!laneVideoBin) return;
  if (activeVideoLane >= scene.count) activeVideoLane = 0;
  for (let n = 0; n < laneSources.length; n++) laneSources[n]?.video?.remove();
  laneVideoBin.innerHTML = '';
  if (laneVideoPark) laneVideoPark.innerHTML = '';
  fillVideoCharacterSelect();

  for (let n = 0; n < scene.count; n++) {
    if (n === activeVideoLane) continue;
    const parked = ensureLaneSource(n);
    parked.video.controls = false;
    parked.video.style.cssText = 'width:2px;height:2px;opacity:0;position:absolute;pointer-events:none;';
    laneVideoPark?.appendChild(parked.video);
  }

  const i = activeVideoLane;
  const slot = ensureLaneSource(i);
  const row = document.createElement('div');
  row.className = 'lane-video-row';

  const title = document.createElement('div');
  title.style.color = laneColor(i);
  title.style.fontWeight = '600';
  title.dataset.laneLabel = String(i);
  title.textContent = laneLabel(i);

  const file = document.createElement('input');
  file.type = 'file';
  file.accept = 'video/*';
  file.style.marginTop = '4px';
  file.addEventListener('change', (ev) => {
    const picked = ev.target.files?.[0];
    if (!picked) return;
    loadLaneVideo(i, picked).catch((err) => {
      console.error(err);
      setStatus('Video error:', err?.message || String(err), 'err');
    });
  });

  const mirror = document.createElement('label');
  mirror.className = 'toggle';
  const mirrorInput = document.createElement('input');
  mirrorInput.type = 'checkbox';
  mirrorInput.checked = !!scene.lanes[i]?.mirror;
  mirrorInput.addEventListener('change', () => {
    scene.lanes[i].mirror = mirrorInput.checked;
    scheduleAutosave();
    if (laneViews[i]?.lane.running) restartLane(i);
  });
  mirror.append(mirrorInput, document.createTextNode(' Show as recorded'));

  slot.video.controls = true;
  slot.video.muted = true;
  slot.video.playsInline = true;
  slot.video.loop = scene.loopVideo;
  const previewFlip = scene.lanes[i]?.mirror ? 'scaleX(1)' : 'scaleX(-1)';
  slot.video.style.cssText = `width:100%;max-height:160px;background:#000;display:block;margin-top:4px;transform:${previewFlip}`;

  row.append(title, file, slot.video, mirror);
  laneVideoBin.appendChild(row);
  updateVideoHint();
}

async function loadLaneVideo(i, file) {
  const wasRunning = !!laneViews[i]?.lane.running;
  if (wasRunning) await laneViews[i].lane.stop();
  tracking = laneViews.some((v) => v.lane.running);
  const slot = ensureLaneSource(i);
  if (slot.url) URL.revokeObjectURL(slot.url);
  slot.url = URL.createObjectURL(file);
  slot.name = file.name;
  scene.lanes[i].videoName = file.name;
  scene.videoName = scene.lanes.map((lane) => lane.videoName).filter(Boolean).join(', ');
  slot.video.loop = scene.loopVideo;
  await new Promise((resolve, reject) => {
    const cleanup = () => {
      slot.video.removeEventListener('loadeddata', onOk);
      slot.video.removeEventListener('error', onErr);
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`${file.name} timed out before it could play`));
    }, 30000);
    const finish = (fn) => {
      clearTimeout(timer);
      fn();
    };
    const onOk = () => finish(() => {
      cleanup();
      resolve();
    });
    const onErr = () => finish(() => {
      cleanup();
      const code = slot.video.error?.code;
      const reason = { 1: 'aborted', 2: 'network', 3: 'decode', 4: 'unsupported' }[code] || 'error';
      reject(new Error(`${file.name} could not be played (${reason})`));
    });
    slot.video.addEventListener('loadeddata', onOk);
    slot.video.addEventListener('error', onErr);
    slot.video.src = slot.url;
    if (slot.video.readyState >= 2) onOk();
  });
  updateVideoHint();
  fillVideoCharacterSelect();
  syncPreviewLayout();
  scheduleAutosave();
  updateButtons();
  const missing = scene.count - laneSources.slice(0, scene.count).filter((_, idx) => laneVideoReady(idx)).length;
  if (missing > 0) {
    setStatus('Video loaded:', `${file.name}. Select the next character to upload its video.`, 'ok');
  } else {
    setStatus('Videos ready:', 'choose models, then start tracking. Export merges the panels.', 'ok');
  }
  if (wasRunning && laneVideoReady(i)) await startLane(i);
}

function updateCellAspect(i) {
  const view = laneViews[i];
  if (!view) return;
  const video = laneVideoEl(i);
  const ar = video?.videoWidth ? video.videoWidth / video.videoHeight : 16 / 9;
  view.cellEl.style.setProperty('--ar', String(ar));
}

function updateStageAspect() {
  const layout = LAYOUTS[scene.layoutId] ?? LAYOUTS.full;
  const rows = Math.ceil(scene.count / layout.cols);
  stageEl.style.setProperty('--rows', String(rows));
  let ar0 = 16 / 9;
  const first = laneVideoEl(0);
  if (first?.videoWidth) ar0 = first.videoWidth / first.videoHeight;
  const gridAspect = (layout.cols * ar0) / rows;
  laneViews.forEach((_, i) => updateCellAspect(i));

  const pad = 16;
  const availW = Math.max(120, (stageWrap?.clientWidth ?? 0) - pad);
  const availH = Math.max(120, (stageWrap?.clientHeight ?? 0) - pad);
  if (!availW || !availH || !anyVideoReady()) {
    stageEl.style.removeProperty('width');
    stageEl.style.removeProperty('height');
    stageEl.style.maxWidth = `min(100%, calc((100vh - 220px) * ${gridAspect.toFixed(3)}))`;
    return;
  }
  let w = availW;
  let h = w / gridAspect;
  if (h > availH) {
    h = availH;
    w = h * gridAspect;
  }
  stageEl.style.width = `${Math.round(w)}px`;
  stageEl.style.height = `${Math.round(h)}px`;
  stageEl.style.maxWidth = '100%';
  stageEl.style.maxHeight = '100%';
}

function syncPreviewLayout() {
  document.body.classList.toggle('video-loaded', anyVideoReady());
  document.body.classList.toggle('tracking-active', tracking);
  updateStageAspect();
  if (tracking) laneViews.forEach((v) => v.lane.fitLaneViewport());
  if (typeof updateStageControls === 'function') updateStageControls();
}

function setLaneState(i, text) {
  const view = laneViews[i];
  if (!view) return;
  view.stateEl.textContent = text;
  view.cardStateEl.textContent = text;
}

/* ------------------------------------------------------------ stage/lanes */

async function disposeLanes() {
  await Promise.all(laneViews.map((v) => v.lane.stop().catch(() => {})));
  laneViews.forEach((v) => v.lane.audioLip.dispose());
  laneViews = [];
}

async function rebuildStage() {
  await disposeLanes();
  stageEl.innerHTML = '';
  lanesEl.innerHTML = '';

  const layout = LAYOUTS[scene.layoutId] ?? LAYOUTS.full;
  stageEl.style.setProperty('--cols', String(layout.cols));
  const hasVideo = anyVideoReady();
  stageEl.hidden = !hasVideo;
  stageEmpty.hidden = hasVideo;

  for (let i = 0; i < scene.count; i++) {
    const cellEl = document.createElement('div');
    cellEl.className = 'lane-cell';
    cellEl.style.setProperty('--lane-color', laneColor(i));
    const viewEl = document.createElement('div');
    viewEl.className = 'lane-view';
    const tagEl = document.createElement('div');
    tagEl.className = 'lane-tag';
    tagEl.textContent = laneLabel(i);
    const stateEl = document.createElement('div');
    stateEl.className = 'lane-state';
    stateEl.textContent = 'Not started';
    const dragHintEl = document.createElement('div');
    dragHintEl.className = 'lane-drag-hint';
    dragHintEl.hidden = true;
    dragHintEl.textContent = 'Drag model · Wheel scale · Alt+wheel depth · Right-drag rotate';
    cellEl.append(viewEl, tagEl, stateEl, dragHintEl);
    stageEl.appendChild(cellEl);

    const lane = new PodcastLane({ index: i, viewEl, settings: scene.lanes[i], onStatus: (text) => setLaneState(i, text) });
    const cardEl = buildLaneCard(i);
    lane.setPlacementDragHandler(() => {
      syncCard(cardEl, i);
      scheduleAutosave();
    });
    lanesEl.appendChild(cardEl);
    laneViews.push({
      lane,
      cellEl,
      viewEl,
      tagEl,
      stateEl,
      dragHintEl,
      cardEl,
      cardStateEl: cardEl.querySelector('[data-f="state"]'),
    });
  }
  syncPreviewLayout();
  mountLaneVideoRows();
  refreshPresetSelects();
  updateButtons();
}

function numRow(label, path, min, max, step) {
  return `<div class="num-row"><label>${label}</label><input type="number" data-path="${path}" min="${min}" max="${max}" step="${step}" /></div>`;
}

function checkRow(label, path) {
  return `<label class="toggle"><input type="checkbox" data-path="${path}" /> ${label}</label>`;
}

function buildLaneCard(i) {
  const card = document.createElement('div');
  card.className = 'panel lane-card';
  card.dataset.lane = String(i);
  card.style.setProperty('--lane-color', laneColor(i));
  card.innerHTML = `
    <label class="field-label">Name</label>
    <input type="text" data-path="label" maxlength="60" />
    <p class="hint" data-f="state">Not started</p>
    <div class="btn-row">
      <button type="button" class="secondary" data-act="lane-start" disabled>Start tracking</button>
      <button type="button" class="secondary" data-act="lane-stop" disabled>Stop</button>
    </div>

    <label class="field-label">Character preset</label>
    <select data-role="preset"><option value="">— Saved characters —</option></select>
    <p class="hint">Save as stores this character on the server. Any browser that opens this site can load it.</p>
    <div class="btn-row">
      <button type="button" class="secondary" data-act="preset-save-as">Save as…</button>
      <button type="button" class="secondary" data-act="preset-update">Update</button>
      <button type="button" class="secondary" data-act="preset-load">Load</button>
    </div>
    <div class="btn-row">
      <button type="button" class="secondary" data-act="preset-rename">Rename</button>
      <button type="button" class="tertiary" data-act="preset-delete">Delete</button>
    </div>

    <label class="field-label">3D model</label>
    <select data-role="model"></select>
    <div class="btn-row"><button type="button" class="primary" data-act="model-load" disabled>Load model</button></div>

    <details open>
      <summary>Model position and body</summary>
      <div style="margin-top:6px">
        ${checkRow('Follow face (model covers the video face)', 'followFace')}
        <p class="hint">On: the head stays on the video face. Off: place the model by hand (drag, wheel).</p>
        <details open>
          <summary>Tracking direction</summary>
          <div style="margin-top:6px">
            ${checkRow('Invert left / right', 'tracking.invertX')}
            ${checkRow('Invert up / down', 'tracking.invertY')}
            ${checkRow('Follow head rotation', 'tracking.followRotation')}
            ${checkRow('Invert head turn', 'tracking.invertYaw')}
            ${checkRow('Invert nod', 'tracking.invertPitch')}
            ${checkRow('Invert tilt', 'tracking.invertRoll')}
            ${numRow('Move amount', 'tracking.moveGain', 0, 4, 0.05)}
            ${numRow('Depth amount', 'tracking.depthGain', 0, 4, 0.05)}
            ${numRow('Turn amount', 'tracking.rotGain', 0, 3, 0.05)}
            ${numRow('Smoothing', 'tracking.smoothing', 0, 0.95, 0.01)}
            <p class="hint">Left/right reverses the slide and the turn. Up/down reverses the slide and the nod. Head turn, nod and tilt each reverse that rotation again, so you can fix one axis. Move, depth and turn amounts use 1 for full tracking and 0 to hold that axis still. The numbers under this list show the values the model is using.</p>
            <button type="button" class="secondary" data-act="tracking-reset">Reset tracking</button>
          </div>
        </details>
        <pre data-f="track" style="white-space:pre-wrap;margin:6px 0;font-size:11px;line-height:1.45;color:#c5d4e8">No tracking data yet. Press Start tracking.</pre>
        ${numRow('Pos X', 'placement.posX', -20, 20, 0.001)}
        ${numRow('Pos Y', 'placement.posY', -20, 20, 0.001)}
        ${numRow('Pos Z', 'placement.posZ', -20, 20, 0.001)}
        ${numRow('Rot X (°)', 'placement.rotX', -180, 180, 1)}
        ${numRow('Rot Y (°)', 'placement.rotY', -180, 180, 1)}
        ${numRow('Rot Z (°)', 'placement.rotZ', -180, 180, 1)}
        ${numRow('Scale', 'placement.scaleMul', 0.1, 10, 0.01)}
        ${checkRow('Head / face', 'bodyParts.showHead')}
        ${checkRow('Hair', 'bodyParts.showHair')}
        ${checkRow('Torso / outfit', 'bodyParts.showBody')}
        ${checkRow('Arms / hands', 'bodyParts.showArms')}
        ${checkRow('Legs / feet', 'bodyParts.showLegs')}
        ${checkRow('Head only (hide rest)', 'bodyParts.headOnly')}
        <div class="btn-row">
          <button type="button" class="secondary" data-act="auto-fit">Auto-fit to face</button>
          <button type="button" class="secondary" data-act="snap-visible">Center on screen</button>
          <button type="button" class="secondary" data-act="reset-placement">Reset position</button>
        </div>
      </div>
    </details>

    <details>
      <summary>Facial settings</summary>
      <div style="margin-top:6px">
        ${checkRow('Override Settings page values for this character', 'face.override')}
        ${numRow('Expression intensity', 'face.expressions', 0, 5, 0.05)}
        ${numRow('Eye intensity', 'face.eyes', 0, 5, 0.05)}
        ${numRow('Mouth intensity', 'face.mouth', 0, 5, 0.05)}
        ${numRow('Audio lip-sync', 'face.audioLipSync', 0, 5, 0.05)}
        ${numRow('Smoothing', 'face.smoothing', 0, 1, 0.01)}
        ${checkRow('Expressions on', 'face.enabledExpressions')}
        ${checkRow('Eyes on', 'face.enabledEyes')}
        ${checkRow('Mouth on', 'face.enabledMouth')}
        ${checkRow('Audio lip-sync on', 'face.enabledAudioLipSync')}
        <p class="hint">Off = this character follows the global <a href="settings.html" style="color:#6eb5ff">Settings</a> page.</p>
      </div>
    </details>

    <details>
      <summary>Voice (VoxCPM)</summary>
      <div style="margin-top:6px">
        <label class="field-label">Voice style prompt</label>
        <textarea data-path="voice.prompt" maxlength="1000" placeholder="e.g. Relaxed young male voice, slightly nasal, very casual and chill."></textarea>
        ${numRow('CFG value', 'voice.cfg', 0.5, 5, 0.1)}
        ${checkRow('Normalize output', 'voice.normalize')}
        ${checkRow('Denoise reference', 'voice.denoise')}
        ${checkRow('Clone from reference audio', 'voice.cloneEnabled')}
        <label class="field-label" style="margin-top:6px">Reference audio URL</label>
        <input type="url" data-path="voice.refAudioUrl" placeholder="https://…/reference.wav" autocomplete="off" style="width:100%" />
        <p class="hint">Used for TTS when no file is chosen below (per character). After Generate, each line shows &quot;Voice clone (URL ref)&quot; if the reference was sent.</p>
        <label class="field-label" style="margin-top:6px">Or upload reference file</label>
        <input type="file" data-role="ref-file" accept="audio/*" style="margin-top:6px" />
        <p class="hint" data-f="ref-name"></p>
        ${checkRow('Use reference transcript', 'voice.usePromptText')}
        <textarea data-path="voice.promptText" maxlength="2000" placeholder="Exact transcript of the reference audio"></textarea>
        <div class="btn-row"><button type="button" class="secondary" data-act="ref-clear">Remove reference</button></div>
      </div>
    </details>
  `;
  syncCard(card, i);
  bindCard(card, i);
  return card;
}

/** Manual mode edits placementManual. Face tracking edits placement. The card paths stay `placement.*`. */
function storedSettingsPath(path) {
  if (scene.manualMode && typeof path === 'string' && path.startsWith('placement.')) {
    return `placementManual.${path.slice('placement.'.length)}`;
  }
  return path;
}

/** Push current settings into the card's inputs. */
function syncCard(card, i) {
  const settings = scene.lanes[i];
  card.querySelectorAll('[data-path]').forEach((el) => {
    const v = getByPath(settings, storedSettingsPath(el.dataset.path));
    if (el.type === 'checkbox') el.checked = !!v;
    else el.value = v ?? '';
  });
  fillModelSelect(card.querySelector('[data-role="model"]'), settings);
  const refName = card.querySelector('[data-f="ref-name"]');
  if (refName) {
    const url = settings.voice.refAudioUrl?.trim();
    if (refBlobs[i]) {
      refName.textContent = `Reference file: ${settings.voice.refName || 'uploaded audio'}`;
    } else if (settings.voice.cloneEnabled && url) {
      refName.textContent = `Reference URL: ${url}`;
    } else if (settings.voice.refName) {
      refName.textContent = `Reference "${settings.voice.refName}" is not loaded — choose the file again.`;
    } else {
      refName.textContent = settings.voice.cloneEnabled
        ? 'No reference file — will use URL when generating.'
        : 'Voice cloning off — style prompt only.';
    }
  }
}

function fillModelSelect(select, settings) {
  if (!select) return;
  select.innerHTML = '';
  let found = false;
  for (const m of models) {
    const opt = document.createElement('option');
    opt.value = m.id;
    opt.textContent = m.builtIn ? m.name : `${m.name} (uploaded)`;
    select.appendChild(opt);
    if (m.id === settings.modelId) found = true;
  }
  if (!found) {
    const opt = document.createElement('option');
    opt.value = settings.modelId;
    opt.textContent = `${settings.modelName || settings.modelId} (missing)`;
    select.appendChild(opt);
  }
  select.value = settings.modelId;
}

function bindCard(card, i) {
  const onField = (ev) => {
    const el = ev.target;
    if (!(el instanceof HTMLElement)) return;

    if (el.dataset.path) {
      let value;
      if (el.type === 'checkbox') value = el.checked;
      else if (el.type === 'number') {
        value = Number(el.value);
        if (el.value === '' || !Number.isFinite(value)) return;
      } else value = el.value;
      if (!setByPath(scene.lanes[i], storedSettingsPath(el.dataset.path), value)) return;
      if (el.dataset.path === 'label') onLabelChanged(i);
      if (el.dataset.path === 'followFace') {
        laneViews[i]?.lane.syncModelParent();
      }
      if (el.dataset.path === 'bodyParts.headOnly' && value) {
        scene.lanes[i].bodyParts.showHead = true;
        scene.lanes[i].bodyParts.showHair = true;
        syncCard(card, i);
      }
      laneViews[i]?.lane.applySettings();
      scheduleAutosave();
      return;
    }

    if (el.dataset.role === 'preset' && ev.type === 'change') {
      presetLoad(i, card).catch((err) => {
        console.error(err);
        setStatus('Preset load failed:', err?.message || String(err), 'err');
      });
      return;
    }

    if (el.dataset.role === 'model' && ev.type === 'change') {
      scene.lanes[i].modelId = el.value;
      scene.lanes[i].modelName = el.selectedOptions[0]?.textContent ?? '';
      scheduleAutosave();
      if (laneViews[i]?.lane.running) {
        loadLaneModel(i, { initialAutoFit: true, resetPlacement: false }).catch((err) => {
          console.error(err);
          setLaneState(i, `Model failed: ${err?.message || err}`);
        });
      }
      return;
    }

    if (el.dataset.role === 'ref-file' && ev.type === 'change') {
      const file = el.files?.[0];
      if (!file) return;
      refBlobs[i] = file;
      scene.lanes[i].voice.refName = file.name;
      scene.lanes[i].voice.cloneEnabled = true;
      syncCard(card, i);
      scheduleAutosave();
    }
  };
  card.addEventListener('input', onField);
  card.addEventListener('change', onField);
  card.addEventListener('click', (ev) => {
    const btn = ev.target instanceof HTMLElement ? ev.target.closest('[data-act]') : null;
    if (btn) onLaneAction(i, btn.dataset.act, card);
  });
}

function onLabelChanged(i) {
  const label = laneLabel(i);
  if (laneViews[i]) laneViews[i].tagEl.textContent = label;
  linesEl.querySelectorAll('select[data-f="lane"]').forEach((sel) => {
    const opt = sel.options[i];
    if (opt) opt.textContent = label;
  });
  const title = laneVideoBin?.querySelector(`[data-lane-label="${i}"]`);
  if (title) title.textContent = label;
  fillVideoCharacterSelect();
  updateVideoHint();
}

async function onLaneAction(i, act, card) {
  const view = laneViews[i];
  if (!view) return;
  try {
    switch (act) {
      case 'lane-start':
        await startLane(i);
        break;
      case 'lane-stop':
        await view.lane.stop();
        setLaneState(i, 'Stopped');
        tracking = laneViews.some((v) => v.lane.running);
        syncPreviewLayout();
        updateButtons();
        break;
      case 'model-load':
        await loadLaneModel(i, { initialAutoFit: true, resetPlacement: false });
        break;
      case 'auto-fit':
        view.lane.autoFitModel({ resetPlacement: false });
        view.lane.fitLaneViewport();
        syncCard(card, i);
        scheduleAutosave();
        setLaneState(i, `Tracking · ${scene.lanes[i].modelName || 'model'} (auto-fit)`);
        break;
      case 'reset-placement': {
        const target = scene.manualMode ? scene.lanes[i].placementManual : scene.lanes[i].placement;
        Object.assign(target, scene.manualMode ? { ...PODCAST_VISIBLE_PLACEMENT } : { ...PODCAST_DEFAULT_PLACEMENT });
        syncCard(card, i);
        view.lane.applySettings();
        scheduleAutosave();
        break;
      }
      case 'tracking-reset': {
        Object.assign(scene.lanes[i].tracking, { ...DEFAULT_TRACKING });
        syncCard(card, i);
        view.lane.applySettings();
        scheduleAutosave();
        break;
      }
      case 'tracking-flip-x': {
        const t = scene.lanes[i].tracking;
        t.invertX = !t.invertX;
        t.invertYaw = !t.invertYaw;
        t.invertRoll = !t.invertRoll;
        syncCard(card, i);
        scheduleAutosave();
        break;
      }
      case 'snap-visible': {
        scene.lanes[i].followFace = false;
        view.lane.ensureVisibleOnScreen({ resetPlacement: true });
        syncCard(card, i);
        scheduleAutosave();
        setLaneState(i, 'Centered — drag the panel to fine-tune');
        break;
      }
      case 'ref-clear':
        refBlobs[i] = null;
        scene.lanes[i].voice.refName = '';
        if (!scene.lanes[i].voice.refAudioUrl?.trim()) {
          scene.lanes[i].voice.cloneEnabled = false;
        }
        syncCard(card, i);
        scheduleAutosave();
        break;
      case 'preset-save-as':
        await presetSaveAs(i);
        break;
      case 'preset-update':
        await presetUpdate(i, card);
        break;
      case 'preset-load':
        await presetLoad(i, card);
        break;
      case 'preset-rename':
        await presetRename(i, card);
        break;
      case 'preset-delete':
        await presetDelete(card);
        break;
      default:
        break;
    }
  } catch (err) {
    console.error(err);
    setStatus('Error:', err?.message || String(err), 'err');
  }
}

/* -------------------------------------------------------------- tracking */

let framePumpOn = false;
function pumpFrames() {
  if (framePumpOn) return;
  framePumpOn = true;
  const tick = () => {
    if (!tracking) {
      framePumpOn = false;
      return;
    }
    laneViews.forEach((v) => v.lane.drawCropFrame());
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

function ensureTrackingVideo() {
  eachReadyVideo((video) => {
    video.muted = true;
    video.loop = scene.loopVideo;
    const playPromise = video.play();
    if (playPromise && typeof playPromise.catch === 'function') playPromise.catch(() => {});
  });
}

async function startLane(i) {
  const view = laneViews[i];
  if (!view) return;
  if (!laneVideoReady(i)) throw new Error(`Upload a video for ${laneLabel(i)}`);
  const manual = !!scene.manualMode;
  if (!manual) ensureTrackingVideo();
  setLaneState(i, manual ? 'Starting…' : 'Starting tracking…');
  jobLog('tracking start', laneLabel(i), manual ? 'manual' : 'face');
  try {
    await view.lane.start({
      sourceVideo: laneVideoEl(i),
      displayRect: FULL_FRAME,
      mirror: !!scene.lanes[i].mirror,
      hub: null,
      manual,
    });
  } catch (err) {
    setLaneState(i, `Tracking failed: ${err?.message || err} — try Manual mode`);
    jobLog('tracking failed', laneLabel(i), err?.message || String(err));
    throw err;
  }
  tracking = true;
  syncPreviewLayout();
  updateButtons();
  view.lane.fitLaneViewport();
  pumpFrames();
  await loadLaneModel(i, { initialAutoFit: true, resetPlacement: false });
  if (manual) {
    setLaneState(i, `Manual · ${scene.lanes[i].modelName || 'model'} — drag it on the panel to place`);
    return;
  }
  if (scene.lanes[i].followFace) {
    setLaneState(i, 'Detecting face…');
    const found = await view.lane.waitForFaceDetected(8000);
    jobLog('face', laneLabel(i), found ? 'found' : 'not found yet');
    view.lane.syncModelParent();
    setLaneState(
      i,
      found
        ? `Following · ${scene.lanes[i].modelName || 'model'}`
        : 'No face found yet — model shown centred (it follows once a face is detected; check this panel’s crop)'
    );
  } else {
    setLaneState(i, `Manual · ${scene.lanes[i].modelName || 'model'} — use position sliders`);
  }
}

async function loadLaneModel(i, { initialAutoFit = true, resetPlacement = false } = {}) {
  const view = laneViews[i];
  if (!view?.lane.running) throw new Error('Start tracking first');
  setLaneState(i, 'Loading model on face…');
  try {
    jobLog('model loading', laneLabel(i), scene.lanes[i].modelName || scene.lanes[i].modelId || '');
    const source = await view.lane.loadModel({ initialAutoFit, resetPlacement });
    if (!source) {
      jobLog('model missing', laneLabel(i));
      return;
    }
    jobLog('model loaded', laneLabel(i), source.name || '');
    const warn = view.lane.modelMissing ? ' (saved model missing, using default)' : '';
    const mode = scene.lanes[i].followFace ? 'Following face' : 'Manual';
    setLaneState(i, `${mode} · ${source.name}${warn} — drag panel or sliders`);
    if (view.dragHintEl) view.dragHintEl.hidden = false;
    syncCard(view.cardEl, i);
    const select = view.cardEl.querySelector('[data-role="model"]');
    fillModelSelect(select, scene.lanes[i]);
    scheduleAutosave();
  } catch (err) {
    console.error(err);
    setLaneState(i, `Model failed: ${err?.message || err}`);
    jobLog('model failed', laneLabel(i), err?.message || String(err));
    throw err;
  }
}

async function startTracking() {
  if (!allVideosReady()) {
    setStatus('Step 1:', 'Choose the character count, then upload a video for each character', 'warn');
    return;
  }
  $('btn-start').disabled = true;
  if (!scene.manualMode) {
    for (let i = 0; i < scene.lanes.length; i++) {
      scene.lanes[i].followFace = true;
      const card = laneViews[i]?.cardEl;
      if (card) syncCard(card, i);
    }
  }
  setStatus(
    'Step 3:',
    scene.manualMode
      ? 'Starting manual overlay (no face tracking)…'
      : 'Starting face tracking in each panel (same as face-follow)…',
    'warn'
  );
  let started = 0;
  for (let i = 0; i < laneViews.length; i++) {
    try {
      await startLane(i);
      started += 1;
    } catch (err) {
      console.warn(err);
    }
  }
  tracking = laneViews.some((v) => v.lane.running);
  syncPreviewLayout();
  updateButtons();
  if (started === laneViews.length) {
    setStatus('Tracking:', `${started} character${started === 1 ? '' : 's'} running`, 'ok');
  } else {
    setStatus('Tracking:', `${started} of ${laneViews.length} started — see each card for details`, 'err');
  }
  setHud(`Characters: ${laneViews.length} · layout: ${LAYOUTS[scene.layoutId]?.label}`);
  if (tracking) pumpFrames();
}

async function stopTracking() {
  stopPlayback();
  await Promise.all(laneViews.map((v) => v.lane.stop().catch(() => {})));
  laneViews.forEach((_, i) => setLaneState(i, 'Stopped'));
  tracking = false;
  syncPreviewLayout();
  updateButtons();
  setStatus('Stopped.', 'Press Start tracking to run again', 'warn');
  setHud('Idle');
}

const restartTimers = new Map();
function restartLane(i) {
  const view = laneViews[i];
  if (!view?.lane.running) return;
  clearTimeout(restartTimers.get(i));
  restartTimers.set(
    i,
    setTimeout(async () => {
      try {
        await startLane(i);
      } catch (err) {
        console.warn(err);
      }
    }, 300)
  );
}

async function restartAllLanes() {
  for (let i = 0; i < laneViews.length; i++) {
    if (laneViews[i].lane.running) {
      try {
        await startLane(i);
      } catch (err) {
        console.warn(err);
      }
    }
  }
}

/* ------------------------------------------------- layout / character count */

async function applyCount(count, layoutId) {
  const wasTracking = tracking;
  if (tracking) await stopTracking();
  const n = clampCount(count);
  scene.count = n;
  scene.layoutId =
    isLayoutId(layoutId) && LAYOUTS[layoutId].count === n ? layoutId : defaultLayoutId(n);
  scene.rects = layoutRects(scene.layoutId);
  while (scene.lanes.length < n) scene.lanes.push(normalizeLaneSettings(null, scene.lanes.length));
  scene.lanes.length = n;
  refBlobs = Array.from({ length: n }, (_, i) => refBlobs[i] ?? null);
  trimLaneSources(n);
  lines.forEach((l) => {
    l.lane = Math.min(l.lane, n - 1);
  });
  fillLayoutSelect();
  await rebuildStage();
  renderLines();
  scheduleAutosave();
  if (wasTracking && allVideosReady()) await startTracking();
}

function fillLayoutSelect() {
  const select = $('sel-layout');
  select.innerHTML = '';
  for (const id of layoutIdsForCount(scene.count)) {
    const opt = document.createElement('option');
    opt.value = id;
    opt.textContent = LAYOUTS[id].label;
    select.appendChild(opt);
  }
  select.value = scene.layoutId;
}

function syncGlobalControls() {
  $('sel-count').value = String(scene.count);
  fillLayoutSelect();
  $('opt-loop').checked = scene.loopVideo;
  $('opt-play-video').checked = scene.playVideo;
  $('opt-manual').checked = scene.manualMode;
  $('opt-gap').value = String(scene.gapSec);
  $('api-base').value = scene.apiBase;
  eachReadyVideo((video) => {
    video.loop = scene.loopVideo;
  });
  updateVideoHint();
}

/* ------------------------------------------------------------ script lines */

function laneOptionsHtml(selected) {
  return Array.from({ length: scene.count }, (_, i) =>
    `<option value="${i}"${i === selected ? ' selected' : ''}>${esc(laneLabel(i))}</option>`
  ).join('');
}

function buildLineRow(line) {
  const row = document.createElement('div');
  row.className = 'line-row';
  row.dataset.id = line.id;
  row.innerHTML = `
    <div class="line-head">
      <select data-f="lane" aria-label="Speaking character">${laneOptionsHtml(line.lane)}</select>
      <span class="badge" data-f="badge"></span>
    </div>
    <textarea data-f="text" maxlength="4000" placeholder="What does this character say?"></textarea>
    <div class="line-actions">
      <button type="button" class="primary" data-act="gen">Generate</button>
      <button type="button" class="secondary" data-act="play">Play</button>
      <button type="button" class="secondary" data-act="dl">Download</button>
      <button type="button" class="secondary" data-act="up" title="Move up">Up</button>
      <button type="button" class="secondary" data-act="down" title="Move down">Down</button>
      <button type="button" class="secondary" data-act="dup">Duplicate</button>
      <button type="button" class="tertiary" data-act="del">Delete</button>
    </div>
    <div class="line-msg" data-f="msg"></div>`;
  row.querySelector('textarea').value = line.text;
  patchRow(line, row);
  return row;
}

function rowFor(line) {
  return linesEl.querySelector(`[data-id="${CSS.escape(line.id)}"]`);
}

function patchRow(line, row = rowFor(line)) {
  if (!row) return;
  row.style.setProperty('--lane-color', laneColor(line.lane));
  const badge = row.querySelector('[data-f="badge"]');
  badge.className = `badge ${line.status}`;
  badge.textContent =
    line.status === 'ready'
      ? `Ready · ${formatSeconds(line.duration)}`
      : { pending: 'Pending', generating: 'Generating…', error: 'Error' }[line.status] || line.status;
  const msgEl = row.querySelector('[data-f="msg"]');
  if (line.status === 'error') msgEl.textContent = line.error;
  else if (line.status === 'generating' && line.queueHint) msgEl.textContent = line.queueHint;
  else if (line.status === 'ready' && line.refNote) msgEl.textContent = line.refNote;
  else msgEl.textContent = '';
  const genBtn = row.querySelector('[data-act="gen"]');
  genBtn.textContent = line.status === 'ready' ? 'Regenerate' : 'Generate';
  genBtn.disabled = genAbort !== null;
  row.querySelector('[data-act="play"]').disabled = !line.blob || line.status !== 'ready';
  row.querySelector('[data-act="dl"]').disabled = !line.blob || line.status !== 'ready';
}

function renderLines() {
  linesEl.innerHTML = '';
  for (const line of lines) linesEl.appendChild(buildLineRow(line));
  updateSummary();
  updateButtons();
  if (editOpen) renderEditGrid();
}

function updateSummary() {
  const total = lines.length;
  const ready = lines.filter((l) => l.status === 'ready').length;
  const failed = lines.filter((l) => l.status === 'error').length;
  $('gen-summary').textContent = total
    ? `${total} line${total === 1 ? '' : 's'} · ${ready} ready · ${failed} failed`
    : 'No lines yet.';
}

function addLine(afterId = '') {
  const lane = lines.length ? (lines[lines.length - 1].lane + 1) % scene.count : 0;
  const line = toRuntimeLine({ id: newLineId(), lane, text: '' });
  const at = afterId ? lines.findIndex((l) => l.id === afterId) + 1 : lines.length;
  lines.splice(at, 0, line);
  renderLines();
  rowFor(line)?.querySelector('textarea')?.focus();
  scheduleAutosave();
}

function applyPastedScript() {
  const parts = String($('script-paste')?.value || '')
    .split(/\r?\n/)
    .map((row) => row.trim())
    .filter(Boolean);
  if (!parts.length) {
    setStatus('Script:', 'Add one spoken line per row', 'warn');
    return;
  }
  const count = Math.max(1, scene.count || 1);
  lines = parts.map((text, i) => toRuntimeLine({
    id: newLineId(),
    lane: i % count,
    text,
  }));
  renderLines();
  scheduleAutosave();
  setStatus('Script:', `${lines.length} line${lines.length === 1 ? '' : 's'} assigned across ${count} character${count === 1 ? '' : 's'}`, 'ok');
}

function invalidateAudio(line) {
  line.blob = null;
  line.duration = 0;
  line.error = '';
  line.refNote = '';
  line.status = 'pending';
}

linesEl.addEventListener('input', (ev) => {
  const el = ev.target;
  const row = el instanceof HTMLElement ? el.closest('[data-id]') : null;
  const line = row ? lines.find((l) => l.id === row.dataset.id) : null;
  if (!line || el.dataset.f !== 'text') return;
  line.text = el.value;
  if (line.status === 'ready' || line.status === 'error') {
    invalidateAudio(line);
    patchRow(line, row);
    updateSummary();
    updateButtons();
  }
  scheduleAutosave();
});

linesEl.addEventListener('change', (ev) => {
  const el = ev.target;
  const row = el instanceof HTMLElement ? el.closest('[data-id]') : null;
  const line = row ? lines.find((l) => l.id === row.dataset.id) : null;
  if (!line || el.dataset.f !== 'lane') return;
  line.lane = Number(el.value) || 0;
  invalidateAudio(line);
  patchRow(line, row);
  updateSummary();
  updateButtons();
  scheduleAutosave();
});

linesEl.addEventListener('click', async (ev) => {
  const btn = ev.target instanceof HTMLElement ? ev.target.closest('[data-act]') : null;
  const row = btn?.closest('[data-id]');
  const idx = row ? lines.findIndex((l) => l.id === row.dataset.id) : -1;
  if (!btn || idx < 0) return;
  const line = lines[idx];
  switch (btn.dataset.act) {
    case 'gen':
      await runGenerate([line]);
      break;
    case 'play':
      await playSequence([idx]);
      break;
    case 'dl':
      if (line.blob) downloadBlob(line.blob, `${safeFileName(laneLabel(line.lane), 'line')}_${idx + 1}.wav`);
      break;
    case 'up':
    case 'down': {
      const to = btn.dataset.act === 'up' ? idx - 1 : idx + 1;
      if (to < 0 || to >= lines.length) break;
      [lines[idx], lines[to]] = [lines[to], lines[idx]];
      renderLines();
      scheduleAutosave();
      break;
    }
    case 'dup': {
      const copy = toRuntimeLine({ id: newLineId(), lane: line.lane, text: line.text });
      lines.splice(idx + 1, 0, copy);
      renderLines();
      scheduleAutosave();
      break;
    }
    case 'del':
      lines.splice(idx, 1);
      renderLines();
      scheduleAutosave();
      break;
    default:
      break;
  }
});

/* ------------------------------------------------------- audio generation */

function audioDuration(blob) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const audio = new Audio();
    const finish = (d) => {
      URL.revokeObjectURL(url);
      resolve(Number.isFinite(d) ? d : 0);
    };
    audio.preload = 'metadata';
    audio.onloadedmetadata = () => finish(audio.duration);
    audio.onerror = () => finish(0);
    setTimeout(() => finish(0), 4000);
    audio.src = url;
  });
}

/** Copy voice fields from lane cards into `scene` so Generate uses the latest URL/checkboxes. */
function flushVoiceFromCards() {
  laneViews.forEach((view, i) => {
    const card = view?.cardEl;
    if (!card) return;
    card.querySelectorAll('[data-path^="voice."]').forEach((el) => {
      const path = el.dataset.path;
      if (!path) return;
      let value;
      if (el.type === 'checkbox') value = el.checked;
      else if (el.type === 'number') {
        value = Number(el.value);
        if (el.value === '' || !Number.isFinite(value)) return;
      } else value = el.value;
      setByPath(scene.lanes[i], path, value);
    });
    const voice = scene.lanes[i].voice;
    if (!voice.refAudioUrl?.trim() && !refBlobs[i]) {
      voice.refAudioUrl = DEFAULT_REF_AUDIO_URL;
    }
    if (refBlobs[i] || voice.refAudioUrl?.trim()) {
      voice.cloneEnabled = true;
    }
  });
}

/** Upload each character's reference wav once per generation run. */
function fetchableRefAudioUrl(url) {
  const raw = String(url || '').trim();
  if (!raw) return '';
  try {
    // Fetch the file itself. A local /ref-audio-proxy path is not a proxy here, so it
    // returned the page HTML and the voice service rejected it as unreadable audio.
    return new URL(raw, location.href).href;
  } catch {
    return raw;
  }
}

async function referenceFor(laneIndex, base, signal, cache) {
  const voice = scene.lanes[laneIndex]?.voice;
  if (!voice?.cloneEnabled) return null;
  if (!cache.has(laneIndex)) {
    cache.set(
      laneIndex,
      prepareReferenceFileData({
        base,
        blob: refBlobs[laneIndex],
        url: voice.refAudioUrl,
        name: voice.refName || 'clone_reference.wav',
        mapFetchUrl: fetchableRefAudioUrl,
        signal,
      })
    );
  }
  return await cache.get(laneIndex);
}

const SPEECH_CACHE_MS = 30 * 60 * 1000;
const speechMem = new Map();

function speechCacheKey(line) {
  const voice = scene.lanes[line.lane]?.voice || {};
  const ref = refBlobs[line.lane];
  return JSON.stringify({
    text: line.text.trim(),
    base: resolveTtsBase(scene.apiBase),
    lane: line.lane,
    prompt: voice.prompt || '',
    promptText: voice.usePromptText ? voice.promptText || '' : '',
    cfg: voice.cfg,
    normalize: !!voice.normalize,
    denoise: !!voice.denoise,
    clone: !!voice.cloneEnabled,
    refUrl: voice.cloneEnabled ? voice.refAudioUrl || '' : '',
    refSize: voice.cloneEnabled && ref?.size ? ref.size : 0,
  });
}

function openSpeechDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('podcast-speech-cache', 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains('clips')) req.result.createObjectStore('clips');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function readSpeechCache(key) {
  const mem = speechMem.get(key);
  if (mem && Date.now() - mem.at < SPEECH_CACHE_MS) return mem;
  if (mem) speechMem.delete(key);
  try {
    const db = await openSpeechDb();
    const row = await new Promise((resolve, reject) => {
      const q = db.transaction('clips', 'readonly').objectStore('clips').get(key);
      q.onsuccess = () => resolve(q.result || null);
      q.onerror = () => reject(q.error);
    });
    db.close();
    if (!row?.blob || Date.now() - row.at >= SPEECH_CACHE_MS) {
      if (row) {
        const drop = await openSpeechDb();
        drop.transaction('clips', 'readwrite').objectStore('clips').delete(key);
        drop.close();
      }
      return null;
    }
    speechMem.set(key, row);
    return row;
  } catch {
    return null;
  }
}

async function writeSpeechCache(key, blob, duration) {
  const row = { at: Date.now(), blob, duration };
  speechMem.set(key, row);
  try {
    const db = await openSpeechDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction('clips', 'readwrite');
      tx.objectStore('clips').put(row, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    /* The in-memory copy still covers this session. */
  }
}

async function generateLine(line, signal, cache) {
  const text = line.text.trim();
  if (!text) throw new Error('Line is empty');
  const hit = await readSpeechCache(speechCacheKey(line));
  if (hit?.blob) {
    line.blob = hit.blob;
    line.duration = hit.duration || (await audioDuration(hit.blob));
    line.refNote = 'Cached speech · same script, under 30 min';
    line.queueHint = '';
    return true;
  }
  const voice = scene.lanes[line.lane].voice;
  const base = resolveTtsBase(scene.apiBase);
  let refFile = null;
  line.refNote = '';
  if (voice.cloneEnabled) {
    refFile = await referenceFor(line.lane, base, signal, cache);
    if (!refFile) {
      throw new Error(
        `${laneLabel(line.lane)}: enable a reference URL or upload a WAV under Voice (VoxCPM).`
      );
    }
    const uploaded = refFile?.path?.startsWith('/') ? 'uploaded to TTS' : 'reference sent';
    const via = refBlobs[line.lane]?.size
      ? `file · ${uploaded}`
      : voice.refAudioUrl?.trim()
        ? `URL · ${uploaded}`
        : uploaded;
    line.refNote = `Voice clone (${via}) · ${laneLabel(line.lane)}`;
  } else {
    line.refNote = 'Style prompt only (no clone)';
  }
  const payload = buildVoxCpmPayload({
    text,
    prompt: voice.prompt,
    refFile,
    usePromptText: voice.usePromptText,
    promptText: voice.promptText,
    cfg: voice.cfg,
    normalize: voice.normalize,
    denoise: voice.denoise,
  });
  line.queueHint = '';
  const { blob } = await generateSpeech({
    base,
    payload,
    signal,
    timeoutMs: timeoutSec * 1000,
    onQueueWait: ({ attempt, maxRetries, waitMs }) => {
      line.queueHint = `Hugging Face queue busy — retrying in ${Math.ceil(waitMs / 1000)}s (${attempt}/${maxRetries})…`;
      patchRow(line);
      setStatus('Space queue:', `Waiting to run VoxCPM… ${line.queueHint}`, 'warn');
    },
  });
  line.queueHint = '';
  line.blob = blob;
  line.duration = await audioDuration(blob);
  await writeSpeechCache(speechCacheKey(line), blob, line.duration);
  return false;
}

/** Generate lines three at a time. Failures get one more pass after the rest finish. */
async function runGenerate(targets) {
  if (genAbort || !targets.length) return;
  flushVoiceFromCards();
  genAbort = new AbortController();
  const { signal } = genAbort;
  const cache = new Map();
  const batchSize = 3;
  updateButtons();
  setStatus(
    'Generating:',
    targets.length === 1 ? '1 line' : `${targets.length} lines, ${batchSize} at a time`,
    'warn'
  );

  let ok = 0;
  let cached = 0;
  let cancelled = false;
  const failed = [];

  const runOne = async (line, label) => {
    const prev = { status: line.status, blob: line.blob, duration: line.duration };
    line.status = 'generating';
    line.error = '';
    jobLog('speech', label, line.text.slice(0, 80));
    patchRow(line);
    updateSummary();
    try {
      const fromCache = await generateLine(line, signal, cache);
      line.status = 'ready';
      jobLog('speech ready', fromCache ? 'cache' : 'generated', `${Math.round(line.duration || 0)}s`);
      return { ok: true, cached: !!fromCache };
    } catch (err) {
      if (signal.aborted) {
        Object.assign(line, prev);
        return { cancelled: true };
      }
      line.status = 'error';
      line.error = err?.message || String(err);
      line.blob = null;
      line.duration = 0;
      jobLog('speech failed', err?.message || String(err));
      return { ok: false };
    } finally {
      patchRow(line);
      updateSummary();
    }
  };

  const runBatch = async (batch, pass) => {
    const results = await Promise.all(
      batch.map((line) => runOne(line, `${pass}${targets.indexOf(line) + 1}/${targets.length}`))
    );
    results.forEach((result, i) => {
      if (result.cancelled) cancelled = true;
      else if (result.ok) {
        ok += 1;
        if (result.cached) cached += 1;
      } else failed.push(batch[i]);
    });
  };

  for (let i = 0; i < targets.length && !cancelled; i += batchSize) {
    const batch = targets.slice(i, i + batchSize);
    setStatus('Generating:', `${Math.min(i + batch.length, targets.length)} of ${targets.length}`, 'warn');
    await runBatch(batch, '');
  }

  if (!cancelled && failed.length) {
    const retry = failed.splice(0, failed.length);
    setStatus('Retrying speech:', `${retry.length} line${retry.length === 1 ? '' : 's'} that failed`, 'warn');
    for (let i = 0; i < retry.length && !cancelled; i += batchSize) {
      await runBatch(retry.slice(i, i + batchSize), 'retry ');
    }
  }

  genAbort = null;
  updateButtons();
  lines.forEach((l) => patchRow(l));
  if (cancelled) setStatus('Cancelled.', `${ok} generated before cancel`, 'warn');
  else if (failed.length) setStatus('Generation finished:', `${ok} ready, ${failed.length} failed (use Retry failed)`, 'err');
  else if (cached) setStatus('Generation finished:', `${ok} ready · ${cached} reused from the last 30 minutes`, 'ok');
  else setStatus('Generation finished:', `${ok} line${ok === 1 ? '' : 's'} ready — press Play all`, 'ok');
}

/* --------------------------------------------------------------- edit mode */

let editOpen = false;
let previewOn = false;
/** Set when a job link names a device, so export uses it even with editing off. */
let useJobDevice = false;
const liveShot = { device: 'desktop', cue: null, image: null, t0: 0 };
const editImages = new Map();

function optionList(ids, selected) {
  return ids.map((id) => `<option value="${esc(id)}"${id === selected ? ' selected' : ''}>${esc(id)}</option>`).join('');
}

function frameDevice() {
  if (editOpen || useJobDevice) return scene.edit?.device || 'desktop';
  return '';
}

function applyDeviceFrame() {
  const device = frameDevice();
  if (!device) {
    stageEl.style.aspectRatio = '';
    stageEl.style.width = '';
    stageEl.style.height = '';
    stageEl.style.maxWidth = '';
  } else {
    const { w, h } = deviceSize(device);
    stageEl.style.aspectRatio = `${w} / ${h}`;
    stageEl.style.height = '100%';
    stageEl.style.width = 'auto';
    stageEl.style.maxWidth = '100%';
  }
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      window.dispatchEvent(new Event('resize'));
      laneViews.forEach((view) => view.lane.relayout?.());
    });
  });
}

function applyHalfAssetLayout(cue) {
  const portrait = scene.edit?.device === 'phone' || scene.edit?.device === 'tablet';
  const pos = portrait && cue?.overlay?.kind === 'image' ? cue.overlay.position : '';
  stageEl.style.boxSizing = 'border-box';
  stageEl.style.paddingTop = '';
  stageEl.style.paddingBottom = '';
  if (pos !== 'top-half' && pos !== 'bottom-half') return;
  const half = `${Math.round(stageEl.clientHeight / 2)}px`;
  if (pos === 'top-half') stageEl.style.paddingTop = half;
  else stageEl.style.paddingBottom = half;
}

function applyLiveGrade(cue, elapsed) {
  const effect = cue?.effect;
  if (effect === 'dim') stageEl.style.filter = 'brightness(0.75)';
  else if (effect === 'warm') stageEl.style.filter = 'sepia(0.35) saturate(1.25)';
  else if (effect === 'cool') stageEl.style.filter = 'hue-rotate(170deg) saturate(0.8)';
  else stageEl.style.filter = '';
  const zoom = effect === 'zoom' ? 1 + Math.min(0.16, elapsed * 0.05) : 1;
  if (zoom !== 1) {
    stageEl.style.transform = `scale(${zoom})`;
    stageEl.style.transformOrigin = 'center center';
  } else {
    stageEl.style.transform = '';
  }
}

const DEVICE_LABELS = {
  phone: 'Phone',
  'phone-landscape': 'Phone landscape',
  tablet: 'Tablet',
  'tablet-landscape': 'Tablet landscape',
  desktop: 'Desktop',
  'desktop-2k': 'Desktop 2K',
  square: 'Square',
};

function editFlags() {
  return scene.edit?.options || { captions: true, assets: true, videoEffects: true, camera: true };
}

function shownCue(cue) {
  return presentCue(cue, editFlags());
}

function syncEditOptionUi() {
  const flags = editFlags();
  const root = $('edit-timeline');
  if (!root) return;
  root.dataset.captions = flags.captions ? '1' : '0';
  root.dataset.assets = flags.assets ? '1' : '0';
  root.dataset.effects = flags.videoEffects ? '1' : '0';
  root.dataset.camera = flags.camera ? '1' : '0';
  root.querySelectorAll('[data-opt]').forEach((input) => {
    input.checked = flags[input.dataset.opt] !== false;
  });
}

function renderEditGrid() {
  const grid = $('edit-grid');
  if (!grid || !editOpen) return;
  scene.edit = syncCues(scene.edit, lines, scene.count);
  syncEditOptionUi();
  const flags = editFlags();
  const positions = overlaysForDevice(scene.edit.device);
  const cameras = ['<option value="-1">Keep split</option>']
    .concat(scene.lanes.map((lane, i) => `<option value="${i}">${esc(lane.label || `Character ${i + 1}`)}</option>`))
    .join('');
  grid.innerHTML = scene.edit.cues.map((cue, i) => {
    const line = lines.find((item) => item.id === cue.lineId);
    const active = liveShot.cue?.lineId === cue.lineId ? ' active' : '';
    const title = esc(line?.text || cue.caption || `Line ${i + 1}`);
    const chips = [];
    if (flags.videoEffects && cue.effect !== 'none') chips.push(cue.effect);
    if (flags.assets && cue.overlay.kind === 'image') chips.push(cue.overlay.query || 'Photo');
    if (flags.camera && cue.camera >= 0) chips.push(scene.lanes[cue.camera]?.label || `Camera ${cue.camera + 1}`);
    if (flags.captions && cue.caption) chips.push('Caption');
    const chipHtml = chips.length
      ? chips.map((chip) => `<span class="tl-chip">${esc(chip)}</span>`).join('')
      : '<span class="tl-chip quiet">Clean</span>';
    return `<div class="edit-row${active}" data-i="${i}">
      <span class="tl-kicker">Line ${String(i + 1).padStart(2, '0')}</span>
      <button type="button" class="tl-title" data-act="focus">${title}</button>
      <div class="tl-chips">${chipHtml}</div>
      <label class="tl-field field-camera">Camera<select data-field="camera">${cameras.replace(`value="${cue.camera}"`, `value="${cue.camera}" selected`)}</select></label>
      <label class="tl-field field-caption">Caption<input type="text" data-field="caption" value="${esc(cue.caption)}" /></label>
      <label class="tl-field field-caption">Caption position<select data-field="captionPos">${optionList(CAPTION_POSITIONS, cue.captionPos)}</select></label>
      <label class="tl-field field-effect">Video effect<select data-field="effect">${optionList(EFFECTS, cue.effect)}</select></label>
      <label class="tl-field field-asset">Asset<select data-field="kind">${optionList(OVERLAY_KINDS, cue.overlay.kind)}</select></label>
      <label class="tl-field field-effect">Region effect<select data-field="overlayEffect"${cue.overlay.kind === 'effect' ? '' : ' disabled'}>${optionList(EFFECTS, cue.overlay.effect)}</select></label>
      <label class="tl-field field-asset">Placement<select data-field="position">${optionList(positions, positions.includes(cue.overlay.position) ? cue.overlay.position : 'background')}</select></label>
      <label class="tl-field field-asset">Pexels search<input type="text" data-field="query" value="${esc(cue.overlay.query)}" ${cue.overlay.kind === 'image' ? '' : 'disabled'} /></label>
      <button type="button" class="secondary field-asset" data-act="asset" ${cue.overlay.kind === 'image' ? '' : 'disabled'}>Find photo</button>
      ${cue.overlay.imageUrl ? `<img class="field-asset" alt="" src="${esc(cue.overlay.imageUrl)}" />` : ''}
      <button type="button" class="secondary" data-act="preview">Preview line</button>
    </div>`;
  }).join('');
}

function readEditRow(row) {
  const i = Number(row.dataset.i);
  const cue = scene.edit.cues[i];
  if (!cue) return;
  const value = (field) => row.querySelector(`[data-field="${field}"]`)?.value;
  cue.camera = Number(value('camera'));
  cue.caption = value('caption') || '';
  cue.captionPos = value('captionPos');
  cue.effect = value('effect');
  cue.overlay.kind = value('kind');
  cue.overlay.effect = value('overlayEffect');
  cue.overlay.position = value('position');
  cue.overlay.query = value('query') || '';
  scene.edit.cues[i] = sanitizeCue(cue, scene.edit.device, scene.count);
  scheduleAutosave();
}

async function cachedImage(url) {
  if (!url) return null;
  if (editImages.has(url)) return editImages.get(url);
  const image = await new Promise((resolve) => {
    const el = new Image();
    el.crossOrigin = 'anonymous';
    el.onload = () => resolve(el);
    el.onerror = () => resolve(null);
    el.src = url;
  });
  editImages.set(url, image);
  return image;
}

function applyCameraCut(cue) {
  const camera = cue && cue.camera >= 0 ? cue.camera : -1;
  stageEl.classList.toggle('edit-solo', camera >= 0);
  laneViews.forEach((view, i) => view.cellEl.classList.toggle('edit-focus', i === camera));
}

function startPreviewPaint() {
  const canvas = $('edit-preview');
  if (!canvas) return;
  canvas.style.display = 'block';
  if (previewOn) return;
  previewOn = true;
  const tick = () => {
    if (!liveShot.cue) {
      previewOn = false;
      canvas.style.display = 'none';
      return;
    }
    const box = stageEl.getBoundingClientRect();
    const wrap = stageWrap.getBoundingClientRect();
    canvas.style.left = `${box.left - wrap.left}px`;
    canvas.style.top = `${box.top - wrap.top}px`;
    canvas.style.width = `${box.width}px`;
    canvas.style.height = `${box.height}px`;
    canvas.width = Math.max(2, Math.round(box.width));
    canvas.height = Math.max(2, Math.round(box.height));
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const elapsed = (performance.now() - liveShot.t0) / 1000;
    const view = shownCue(liveShot.cue);
    applyHalfAssetLayout(view);
    applyLiveGrade(view, elapsed);
    const grade = view.effect;
    const paintCue = grade === 'dim' || grade === 'warm' || grade === 'cool'
      ? { ...view, effect: 'none' }
      : view;
    const behind = paintCue.overlay?.position === 'background';
    if (behind) {
      ctx.save();
      if (paintCue.overlay?.kind === 'image') ctx.globalAlpha = 0.35;
      paintEditOverlays(ctx, canvas.width, canvas.height, paintCue, liveShot.image, elapsed, 'behind');
      ctx.restore();
    }
    paintEditOverlays(ctx, canvas.width, canvas.height, paintCue, liveShot.image, elapsed, 'front');
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

async function showLiveCue(line) {
  if (!editOpen || !line) return;
  scene.edit = syncCues(scene.edit, lines, scene.count);
  const cue = scene.edit.cues.find((item) => item.lineId === line.id) || null;
  liveShot.device = scene.edit.device;
  liveShot.cue = cue;
  liveShot.t0 = performance.now();
  document.querySelectorAll('#edit-grid .edit-row').forEach((row) => {
    const item = scene.edit?.cues?.[Number(row.dataset.i)];
    row.classList.toggle('active', item?.lineId === line.id);
  });
  liveShot.image = await cachedImage(cue?.overlay?.kind === 'image' ? cue.overlay.imageUrl : '');
  applyCameraCut(shownCue(cue));
  startPreviewPaint();
}

function clearLiveCue() {
  liveShot.cue = null;
  liveShot.image = null;
  stageEl.style.transform = '';
  stageEl.style.filter = '';
  stageEl.style.paddingTop = '';
  stageEl.style.paddingBottom = '';
  stageEl.classList.remove('edit-solo');
  laneViews.forEach((view) => view.cellEl.classList.remove('edit-focus'));
  document.querySelectorAll('#edit-grid .edit-row.active').forEach((row) => row.classList.remove('active'));
}

async function pickEditAsset(i) {
  const cue = scene.edit.cues[i];
  const query = cue?.overlay?.query?.trim();
  if (!query) throw new Error('Enter an asset search first');
  const orient = scene.edit?.device === 'phone' || scene.edit?.device === 'tablet'
    ? 'portrait'
    : scene.edit?.device === 'square' ? 'square' : 'landscape';
  const res = await fetch(`./api/assets/edit/assets?query=${encodeURIComponent(query)}&orientation=${orient}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Asset search failed');
  cue.overlay.imageUrl = data.imageUrl;
  cue.overlay.credit = data.credit;
  scene.edit.cues[i] = sanitizeCue(cue, scene.edit.device, scene.count);
  editImages.delete(data.imageUrl);
  scheduleAutosave();
  renderEditGrid();
}

const EDIT_PLAN_MAX_LINES = 4;
const EDIT_PLAN_MAX_CHARS = 700;
const EDIT_PLAN_ATTEMPTS = 5;
const EDIT_PLAN_RETRY_MS = 30_000;

function editPlanChunks(rows) {
  const chunks = [];
  let current = [];
  let chars = 0;
  rows.forEach((row) => {
    const len = String(row.text || '').length;
    const full = current.length >= EDIT_PLAN_MAX_LINES || (current.length && chars + len > EDIT_PLAN_MAX_CHARS);
    if (full) {
      chunks.push(current);
      current = [];
      chars = 0;
    }
    current.push(row);
    chars += len;
  });
  if (current.length) chunks.push(current);
  return chunks;
}

async function requestEditChunk(rows) {
  const res = await fetch('./api/assets/edit/plan', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      device: scene.edit.device,
      laneCount: scene.count,
      options: editFlags(),
      lines: rows,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Edit plan failed (${res.status})`);
  const cues = Array.isArray(data.cues) ? data.cues : [];
  if (!cues.length) throw new Error('Edit plan returned no cues');
  return cues.map((cue) => sanitizeCue(cue, scene.edit.device, scene.count));
}

async function runEditPlan() {
  scene.edit = syncCues(scene.edit, lines, scene.count);
  const rows = lines
    .filter((line) => line.text.trim())
    .map((line) => ({
      lineId: line.id,
      lane: line.lane,
      character: laneLabel(line.lane),
      text: line.text,
    }));
  const chunks = editPlanChunks(rows);
  if (!chunks.length) throw new Error('Script has no lines to edit');
  const cues = [];
  for (let c = 0; c < chunks.length; c++) {
    let lastError = null;
    for (let attempt = 1; attempt <= EDIT_PLAN_ATTEMPTS; attempt++) {
      const part = `Part ${c + 1} of ${chunks.length}`;
      setStatus('Edit:', attempt === 1 ? `${part}…` : `${part}, try ${attempt} of ${EDIT_PLAN_ATTEMPTS}…`, 'warn');
      try {
        cues.push(...(await requestEditChunk(chunks[c])));
        lastError = null;
        break;
      } catch (err) {
        lastError = err;
        jobLog('edit chunk failed', part, `try ${attempt}`, err?.message || String(err));
        if (attempt < EDIT_PLAN_ATTEMPTS) {
          setStatus('Edit:', `${part} failed. Waiting 30s, then try ${attempt + 1}…`, 'warn');
          await sleep(EDIT_PLAN_RETRY_MS);
        }
      }
    }
    if (lastError) throw lastError;
  }
  const planned = new Map(cues.map((cue) => [String(cue.lineId), cue]));
  scene.edit.cues = scene.edit.cues.map((cue) => planned.get(String(cue.lineId)) || cue);
  let photos = 0;
  let photoError = '';
  for (let i = 0; i < scene.edit.cues.length; i++) {
    const cue = scene.edit.cues[i];
    if (cue.overlay.kind === 'image' && cue.overlay.query) {
      try {
        await pickEditAsset(i);
        photos += 1;
      } catch (err) {
        photoError = err?.message || String(err);
      }
    }
  }
  scheduleAutosave();
  renderEditGrid();
  if (photoError && !photos) setStatus('Photos failed:', photoError, 'err');
  else setStatus('Edit ready:', `${photos} photo${photos === 1 ? '' : 's'} from the lyrics. Adjust the timeline, then export.`, photos ? 'ok' : 'warn');
  return { photos, photoError };
}

function setEditOpen(open) {
  editOpen = !!open;
  if (editOpen) {
    scene.edit = syncCues(scene.edit, lines, scene.count);
    const device = $('edit-device');
    if (device) device.value = scene.edit.device;
    $('edit-timeline').hidden = false;
    syncEditOptionUi();
    applyDeviceFrame();
    renderEditGrid();
  } else {
    $('edit-timeline').hidden = true;
    clearLiveCue();
    applyDeviceFrame();
  }
  updateButtons();
}

function bindEditMode() {
  const device = $('edit-device');
  device.innerHTML = Object.keys(EDIT_DEVICES).map((id) => `<option value="${id}">${DEVICE_LABELS[id] || id}</option>`).join('');
  device.value = scene.edit?.device || 'desktop';
  device.addEventListener('change', () => {
    scene.edit.device = device.value;
    scene.edit = syncCues(scene.edit, lines, scene.count);
    applyDeviceFrame();
    renderEditGrid();
    scheduleAutosave();
  });
  $('btn-edit-mode').addEventListener('click', () => {
    setEditOpen(!editOpen);
  });
  $('btn-edit-plan').addEventListener('click', () => {
    runEditPlan().catch((err) => setStatus('Edit failed:', err?.message || String(err), 'err'));
  });
  $('edit-options').addEventListener('change', (ev) => {
    const key = ev.target?.dataset?.opt;
    if (!key) return;
    scene.edit.options = { ...editFlags(), [key]: ev.target.checked };
    syncEditOptionUi();
    renderEditGrid();
    if (liveShot.cue) applyCameraCut(shownCue(liveShot.cue));
    scheduleAutosave();
  });
  $('edit-grid').addEventListener('change', (ev) => {
    const row = ev.target.closest?.('.edit-row');
    if (!row) return;
    readEditRow(row);
    const i = Number(row.dataset.i);
    const line = lines.find((item) => item.id === scene.edit.cues[i]?.lineId);
    if (line) showLiveCue(line);
    renderEditGrid();
  });
  $('edit-grid').addEventListener('click', (ev) => {
    const row = ev.target.closest?.('.edit-row');
    if (!row) return;
    const i = Number(row.dataset.i);
    if (ev.target.dataset.act === 'asset') {
      readEditRow(row);
      pickEditAsset(i).catch((err) => setStatus('Asset failed:', err?.message || String(err), 'err'));
    }
    if (ev.target.dataset.act === 'focus') {
      readEditRow(row);
      const line = lines.find((item) => item.id === scene.edit.cues[i]?.lineId);
      if (line) showLiveCue(line);
    }
    if (ev.target.dataset.act === 'preview') {
      readEditRow(row);
      const line = lines.find((item) => item.id === scene.edit.cues[i]?.lineId);
      const index = lines.indexOf(line);
      if (index >= 0) playSequence([index]);
    }
  });
}

/* ---------------------------------------------------------------- playback */

function setSpeakingCell(index) {
  laneViews.forEach((v, i) => v.cellEl.classList.toggle('speaking', i === index));
}

/** During dialogue playback only the speaking lane animates; idle restores per-panel video routing. */
function setLanesDialogueSpeaker(activeIndex) {
  laneViews.forEach((v, i) => {
    if (activeIndex < 0) v.lane.setExpressionDrive('normal');
    else v.lane.setExpressionDrive(i === activeIndex ? 'dialogue' : 'silent');
  });
}

function markCurrentRow(line) {
  linesEl.querySelectorAll('.line-row').forEach((r) => r.classList.remove('current'));
  if (line) rowFor(line)?.classList.add('current');
}

async function playSequence(indices, { exportRecord = false, exportFormat = 'mp4', exportQuality = '', download = true } = {}) {
  if (play.running) return;
  const queue = indices.filter((i) => lines[i]?.status === 'ready' && lines[i].blob);
  if (!queue.length) {
    setStatus('Nothing to play:', 'generate audio for at least one line first', 'warn');
    return;
  }
  if (exportRecord && !tracking) {
    setStatus('Export:', 'start tracking and load models first', 'warn');
    return;
  }
  if (exportRecord && !PodcastStageRecorder.supported()) {
    setStatus('Export not supported:', 'try Chrome or Edge', 'err');
    return;
  }

  let stageRecorder = null;
  let exportedBlob = null;
  if (exportRecord && editOpen && queue.length) await showLiveCue(lines[queue[0]]);
  if (exportRecord) {
    const layout = LAYOUTS[scene.layoutId] ?? LAYOUTS.full;
    stageRecorder = new PodcastStageRecorder({
      format: exportFormat === 'webm' ? 'webm' : 'mp4',
      quality: exportQuality === 'high' ? 'high' : 'standard',
    });
    stageRecorder._editShot = () => {
      const device = frameDevice();
      if (!device && !(editOpen && liveShot.cue)) return null;
      return {
        device: device || scene.edit?.device || 'desktop',
        cue: editOpen && liveShot.cue ? shownCue(liveShot.cue) : null,
        image: editOpen ? liveShot.image : null,
        t0: liveShot.t0,
      };
    };
    try {
      await stageRecorder.start({ stageEl, laneViews, cols: layout.cols });
    } catch (err) {
      setStatus('Export failed:', err?.message || String(err), 'err');
      return;
    }
    $('export-status').textContent = 'Recording…';
  }

  play.running = true;
  play.paused = false;
  play.cancel = false;
  play.pos = 0;
  play.jump = null;
  updateButtons();

  if (scene.playVideo && anyVideoReady()) {
    eachReadyVideo((video) => {
      video.currentTime = 0;
    });
    playLaneVideos();
  }

  try {
    while (play.pos < queue.length && !play.cancel) {
      const line = lines[queue[play.pos]];
      const view = laneViews[line.lane];
      play.laneIndex = line.lane;
      markCurrentRow(line);
      setSpeakingCell(line.lane);
      setLanesDialogueSpeaker(line.lane);
      await showLiveCue(line);
      $('play-status').textContent = `Line ${queue[play.pos] + 1}: ${laneLabel(line.lane)}`;
      laneViews.forEach((v) => v.lane.stopAudio());
      if (!view) throw new Error('Character view is not available — rebuild the layout');
      if (stageRecorder) {
        try {
          await Promise.all([view.lane.playBlob(line.blob), stageRecorder.playLineAudio(line.blob)]);
        } catch (audioErr) {
          console.warn(audioErr);
          await view.lane.playBlob(line.blob);
        }
      } else {
        await view.lane.playBlob(line.blob);
      }
      setSpeakingCell(-1);
      if (play.cancel) break;
      if (play.jump !== null) {
        play.pos = play.jump;
        play.jump = null;
        continue;
      }
      play.pos += 1;
      if (play.pos < queue.length && scene.gapSec > 0) await sleep(scene.gapSec * 1000);
    }
  } catch (err) {
    console.error(err);
    setStatus('Playback error:', err?.message || String(err), 'err');
  } finally {
    if (stageRecorder) {
      $('export-status').textContent = 'Finishing encode…';
      try {
        const blob = await stageRecorder.stop((pct) => {
          $('export-status').textContent = `Converting to MP4… ${pct}%`;
        });
        if (blob) {
          exportedBlob = blob;
          const base = safeFileName(
            scene.videoName?.replace(/\.[^.]+$/, '') || 'podcast-split',
            'podcast-split'
          );
          const ext = stageRecorder.format === 'webm' || blob.type.includes('webm') ? 'webm' : 'mp4';
          if (download) stageRecorder.download(blob, base);
          setStatus('Export saved:', `${base}.${ext} (${Math.round(blob.size / 1000000)} MB)`, 'ok');
        } else {
          setStatus('Export failed:', 'no recording data', 'err');
        }
      } catch (err) {
        console.error(err);
        setStatus('Export failed:', err?.message || String(err), 'err');
      }
      $('export-status').textContent = 'Idle';
    }
    play.running = false;
    play.paused = false;
    play.laneIndex = -1;
    setSpeakingCell(-1);
    setLanesDialogueSpeaker(-1);
    markCurrentRow(null);
    clearLiveCue();
    if (scene.playVideo) pauseLaneVideos();
    $('play-status').textContent = play.cancel ? 'Stopped' : 'Finished';
    updateButtons();
  }
  return exportedBlob;
}

async function exportDialogueVideo(format = 'mp4') {
  const queue = lines.map((_, i) => i).filter((i) => lines[i]?.status === 'ready' && lines[i].blob);
  if (!queue.length) {
    setStatus('Export:', 'generate audio for at least one script line first', 'warn');
    return;
  }
  const blob = await playSequence(queue, { exportRecord: true, exportFormat: format, download: true });
  if (!blob) return;
  try {
    const saved = await saveJobVideo(blob, scene.videoName || 'podcast-split', (pct) => {
      $('export-status').textContent = `Saving video URL… ${pct}%`;
    });
    const videoUrl = showOutputUrl(saved);
    $('export-status').textContent = 'Video URL ready';
    setStatus('Video URL:', videoUrl, 'ok');
  } catch (err) {
    console.error(err);
    setStatus('Video URL failed:', err?.message || String(err), 'err');
  }
}

function stopPlayback() {
  if (!play.running) return;
  play.cancel = true;
  laneViews.forEach((v) => v.lane.stopAudio());
  setLanesDialogueSpeaker(-1);
}

async function togglePause() {
  if (!play.running) return;
  const view = laneViews[play.laneIndex];
  if (play.paused) {
    play.paused = false;
    if (scene.playVideo) playLaneVideos();
    await view?.lane.resumeAudio();
  } else {
    play.paused = true;
    view?.lane.pauseAudio();
    if (scene.playVideo) pauseLaneVideos();
  }
  updateButtons();
}

function skip(delta) {
  if (!play.running) return;
  play.paused = false;
  if (scene.playVideo) playLaneVideos();
  if (delta < 0) play.jump = Math.max(0, play.pos - 1);
  laneViews[play.laneIndex]?.lane.stopAudio();
  updateButtons();
}

/* --------------------------------------------------- character presets/save */

async function refreshPresetSelects(selectId = getLastPresetId()) {
  const presets = await listCharacterPresets();
  laneViews.forEach((v) => {
    const select = v.cardEl.querySelector('[data-role="preset"]');
    const prev = select.value || selectId;
    select.innerHTML = '<option value="">— Saved characters —</option>';
    for (const p of presets) {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.settings.modelName ? `${p.name} · ${p.settings.modelName}` : p.name;
      select.appendChild(opt);
    }
    const chosen = presets.find((p) => p.id === prev);
    if (!chosen) return;
    select.value = chosen.id;
    const option = [...select.options].find((opt) => opt.value === chosen.id);
    if (option) option.selected = true;
  });
}

function presetSelectValue(card) {
  return card.querySelector('[data-role="preset"]').value;
}

async function presetSaveAs(i) {
  const name = window.prompt('Character preset name', laneLabel(i));
  if (name === null) return;
  const rec = await saveCharacterPreset({
    name,
    settings: scene.lanes[i],
    refBlob: refBlobs[i],
  });
  await refreshPresetSelects(rec.id);
  setStatus('Saved:', `character preset "${rec.name}"`, 'ok');
}

async function presetUpdate(i, card) {
  const id = presetSelectValue(card);
  if (!id) {
    setStatus('Pick a preset first:', 'or use Save as…', 'warn');
    return;
  }
  const rec = await saveCharacterPreset({ id, settings: scene.lanes[i], refBlob: refBlobs[i] });
  await refreshPresetSelects(rec.id);
  setStatus('Updated:', `character preset "${rec.name}"`, 'ok');
}

async function presetLoad(i, card) {
  const id = presetSelectValue(card);
  const preset = id ? await getCharacterPreset(id) : null;
  if (!preset) {
    setStatus('Pick a preset first.', '', 'warn');
    return;
  }
  const next = normalizeLaneSettings(preset.settings, i);
  const cur = scene.lanes[i];
  const keepVideoName = laneSources[i]?.name || cur.videoName;
  const keepMirror = !!cur.mirror;
  Object.keys(cur).forEach((k) => delete cur[k]);
  Object.assign(cur, next);
  cur.videoName = keepVideoName || cur.videoName;
  cur.mirror = keepMirror;
  if (!scene.manualMode) cur.followFace = true;
  refBlobs[i] = preset.refBlob;
  syncCard(card, i);
  onLabelChanged(i);

  const lane = laneViews[i].lane;
  if (lane.running) {
    const sameModel = lane.modelLoaded && lane.loadedModelId === scene.lanes[i].modelId;
    if (sameModel) {
      lane.applySettings();
    } else {
      await loadLaneModel(i, { initialAutoFit: false, resetPlacement: false });
    }
  } else {
    lane.applySettings();
  }
  scheduleAutosave();
  setStatus('Loaded:', `character preset "${preset.name}" into ${laneLabel(i)}`, 'ok');
}

async function presetRename(i, card) {
  const id = presetSelectValue(card);
  const preset = id ? await getCharacterPreset(id) : null;
  if (!preset) return;
  const name = window.prompt('New preset name', preset.name);
  if (name === null) return;
  await saveCharacterPreset({ id, name, settings: preset.settings, refBlob: preset.refBlob });
  await refreshPresetSelects(id);
}

async function presetDelete(card) {
  const id = presetSelectValue(card);
  const preset = id ? await getCharacterPreset(id) : null;
  if (!preset) return;
  if (!window.confirm(`Delete character preset "${preset.name}"?`)) return;
  await deleteCharacterPreset(id);
  await refreshPresetSelects('');
}

/* ------------------------------------------------------------ scene save */

async function refreshSceneSelect(selectId = '') {
  const select = $('scene-select');
  const prev = selectId || select.value;
  const scenes = await listScenes();
  select.innerHTML = '<option value="">— Saved scenes —</option>';
  for (const s of scenes) {
    const opt = document.createElement('option');
    opt.value = s.id;
    opt.textContent = `${s.name} · ${s.scene.count} char`;
    select.appendChild(opt);
  }
  if (scenes.some((s) => s.id === prev)) select.value = prev;
  updateSceneButtons();
}

function updateSceneButtons() {
  const has = !!$('scene-select').value;
  ['scene-update', 'scene-load', 'scene-rename', 'scene-duplicate', 'scene-delete'].forEach((id) => {
    $(id).disabled = !has;
  });
}

function clearLaneMedia() {
  for (const slot of laneSources) {
    if (!slot) continue;
    if (slot.url) URL.revokeObjectURL(slot.url);
    slot.url = '';
    slot.name = '';
    slot.video.removeAttribute('src');
    try {
      slot.video.load();
    } catch {
      /* ignore */
    }
  }
}

function playLaneVideos() {
  eachReadyVideo((video) => {
    video.muted = true;
    video.loop = scene.loopVideo;
    const playPromise = video.play();
    if (playPromise && typeof playPromise.catch === 'function') playPromise.catch(() => {});
  });
}

function pauseLaneVideos() {
  eachReadyVideo((video) => video.pause());
}

function laneVideosPaused() {
  let saw = false;
  let paused = true;
  eachReadyVideo((video) => {
    saw = true;
    if (!video.paused) paused = false;
  });
  return !saw || paused;
}

async function applyScene(next, blobs = []) {
  const wasTracking = tracking;
  if (tracking) await stopTracking();
  clearLaneMedia();
  scene = normalizeScene(next);
  refBlobs = Array.from({ length: scene.count }, (_, i) => blobs[i] ?? null);
  lines = scene.lines.map(toRuntimeLine);
  trimLaneSources(scene.count);
  syncGlobalControls();
  await rebuildStage();
  renderLines();
  scheduleAutosave();
  if (wasTracking && allVideosReady()) await startTracking();
}

async function sceneSaveAs() {
  const name = window.prompt('Scene name', scene.videoName ? scene.videoName.replace(/\.[^.]+$/, '') : 'My podcast');
  if (name === null) return;
  const rec = await saveScene({ name, scene: snapshot(), refBlobs });
  await refreshSceneSelect(rec.id);
  setStatus('Saved:', `scene "${rec.name}"`, 'ok');
}

async function sceneUpdate() {
  const id = $('scene-select').value;
  if (!id) return;
  const rec = await saveScene({ id, scene: snapshot(), refBlobs });
  await refreshSceneSelect(rec.id);
  setStatus('Updated:', `scene "${rec.name}"`, 'ok');
}

async function sceneLoad() {
  const rec = await getScene($('scene-select').value);
  if (!rec) return;
  await applyScene(rec.scene, rec.refBlobs);
  setStatus('Loaded:', `scene "${rec.name}"${allVideosReady() ? '' : ' — upload each character video to continue'}`, 'ok');
}

async function sceneRename() {
  const rec = await getScene($('scene-select').value);
  if (!rec) return;
  const name = window.prompt('New scene name', rec.name);
  if (name === null) return;
  await saveScene({ id: rec.id, name, scene: rec.scene, refBlobs: rec.refBlobs });
  await refreshSceneSelect(rec.id);
}

async function sceneDuplicate() {
  const rec = await getScene($('scene-select').value);
  if (!rec) return;
  const copy = await saveScene({ name: `${rec.name} copy`, scene: rec.scene, refBlobs: rec.refBlobs });
  await refreshSceneSelect(copy.id);
}

async function sceneDelete() {
  const rec = await getScene($('scene-select').value);
  if (!rec || !window.confirm(`Delete scene "${rec.name}"?`)) return;
  await deleteScene(rec.id);
  await refreshSceneSelect('');
}

function sceneExport() {
  const select = $('scene-select');
  const name = select.selectedOptions[0]?.value ? select.selectedOptions[0].textContent.split(' · ')[0] : 'scene';
  const json = sceneToJson(name, snapshot());
  downloadBlob(new Blob([json], { type: 'application/json' }), `podcast-${safeFileName(name, 'scene')}.json`);
}

async function sceneImport(file) {
  if (!file) return;
  const parsed = sceneFromJson(await file.text());
  await applyScene(parsed.scene, []);
  setStatus('Imported:', `"${parsed.name}" — use Save as… to keep it in this browser`, 'ok');
}

/* ----------------------------------------------------------------- buttons */

function updateButtons() {
  const ready = allVideosReady();
  const generating = genAbort !== null;
  const readyLines = lines.filter((l) => l.status === 'ready').length;

  $('btn-start').disabled = !ready || tracking;
  $('btn-stop').disabled = !tracking;
  laneViews.forEach((v, i) => {
    const running = v.lane.running;
    v.cardEl.querySelector('[data-act="lane-start"]').disabled = !laneVideoReady(i) || running;
    v.cardEl.querySelector('[data-act="lane-stop"]').disabled = !running;
    v.cardEl.querySelector('[data-act="model-load"]').disabled = !running;
  });

  $('btn-gen-all').disabled = generating || !lines.length;
  $('btn-gen-retry').disabled = generating || !lines.some((l) => l.status === 'error');
  $('btn-gen-cancel').disabled = !generating;
  $('btn-clear-audio').disabled = generating || !readyLines;
  $('btn-add-line').disabled = false;

  $('btn-play-all').disabled = play.running || !readyLines;
  $('btn-export-mp4').disabled = play.running || !readyLines || !tracking;
  $('btn-export-webm').disabled = play.running || !readyLines || !tracking;
  const namedLines = lines.filter((l) => l.text.trim());
  const audioDone = namedLines.length > 0 && namedLines.every((l) => l.status === 'ready') && !generating;
  $('btn-edit-mode').disabled = !audioDone && !editOpen;
  $('btn-edit-mode').textContent = editOpen ? 'Close editing mode' : 'Video editing mode';
  $('btn-edit-plan').disabled = !editOpen || generating;
  $('btn-pause').disabled = !play.running;
  $('btn-pause').textContent = play.paused ? 'Resume' : 'Pause';
  $('btn-stop-play').disabled = !play.running;
  $('btn-prev').disabled = !play.running;
  $('btn-next').disabled = !play.running;
  lines.forEach((l) => patchRow(l));
}

/* --------------------------------------------------------------- wiring */

$('sel-count').addEventListener('change', (ev) => applyCount(Number(ev.target.value)));
$('sel-video-character').addEventListener('change', (ev) => {
  const next = Number(ev.target.value);
  activeVideoLane = Number.isFinite(next) ? next : 0;
  mountLaneVideoRows();
});
$('sel-layout').addEventListener('change', (ev) => applyCount(scene.count, ev.target.value));
$('btn-start').addEventListener('click', startTracking);
$('btn-stop').addEventListener('click', stopTracking);

$('opt-loop').addEventListener('change', (ev) => {
  scene.loopVideo = ev.target.checked;
  eachReadyVideo((video) => {
    video.loop = scene.loopVideo;
  });
  laneSources.forEach((slot) => {
    if (slot?.video) slot.video.loop = scene.loopVideo;
  });
  scheduleAutosave();
});
$('opt-play-video').addEventListener('change', (ev) => {
  scene.playVideo = ev.target.checked;
  scheduleAutosave();
});
$('opt-manual').addEventListener('change', (ev) => {
  scene.manualMode = ev.target.checked;
  if (!scene.manualMode) {
    scene.lanes.forEach((lane) => {
      lane.followFace = true;
    });
  }
  laneViews.forEach((v, i) => syncCard(v.cardEl, i));
  scheduleAutosave();
  restartAllLanes();
});

/* Stage view controls: video play/pause, model-only canvas, full screen. */
function updateStageControls() {
  const ready = anyVideoReady();
  const vBtn = $('btn-stage-video');
  vBtn.disabled = !ready;
  vBtn.textContent = laneVideosPaused() ? 'Play video' : 'Pause video';
  const modelOnly = document.body.classList.contains('model-only');
  const mBtn = $('btn-stage-modelonly');
  mBtn.setAttribute('aria-pressed', String(modelOnly));
  mBtn.textContent = modelOnly ? 'Show video' : 'Model only';
  $('btn-stage-full').textContent = document.fullscreenElement === stageWrap ? 'Exit full screen' : 'Full screen';
}

$('btn-stage-video').addEventListener('click', () => {
  if (!anyVideoReady()) return;
  if (laneVideosPaused()) playLaneVideos();
  else pauseLaneVideos();
  updateStageControls();
});
$('btn-stage-modelonly').addEventListener('click', () => {
  document.body.classList.toggle('model-only');
  updateStageControls();
});
$('btn-stage-full').addEventListener('click', async () => {
  try {
    if (document.fullscreenElement === stageWrap) await document.exitFullscreen();
    else await stageWrap.requestFullscreen();
  } catch (err) {
    setStatus('Full screen failed:', err?.message || String(err), 'warn');
  }
});
document.addEventListener('fullscreenchange', () => {
  updateStageControls();
  syncPreviewLayout();
});

$('opt-gap').addEventListener('input', (ev) => {
  const v = Number(ev.target.value);
  if (Number.isFinite(v)) scene.gapSec = Math.max(0, Math.min(10, v));
  scheduleAutosave();
});
$('api-base').addEventListener('input', (ev) => {
  scene.apiBase = ev.target.value.trim();
  scheduleAutosave();
});
$('api-timeout').addEventListener('input', (ev) => {
  const v = Number(ev.target.value);
  if (Number.isFinite(v) && v >= 10) timeoutSec = Math.min(900, v);
});

$('btn-add-line').addEventListener('click', () => addLine());
$('btn-script-apply').addEventListener('click', () => applyPastedScript());
$('btn-gen-all').addEventListener('click', () =>
  runGenerate(lines.filter((l) => l.status !== 'ready' && l.text.trim()))
);
$('btn-gen-retry').addEventListener('click', () => runGenerate(lines.filter((l) => l.status === 'error')));
$('btn-gen-cancel').addEventListener('click', () => genAbort?.abort());
$('btn-clear-audio').addEventListener('click', () => {
  stopPlayback();
  lines.forEach(invalidateAudio);
  lines.forEach((l) => patchRow(l));
  updateSummary();
  updateButtons();
});

$('btn-play-all').addEventListener('click', () => playSequence(lines.map((_, i) => i)));
$('btn-export-mp4').addEventListener('click', () => exportDialogueVideo('mp4'));
$('btn-export-webm').addEventListener('click', () => exportDialogueVideo('webm'));
$('btn-pause').addEventListener('click', togglePause);
$('btn-stop-play').addEventListener('click', stopPlayback);
$('btn-prev').addEventListener('click', () => skip(-1));
$('btn-next').addEventListener('click', () => skip(1));

$('scene-select').addEventListener('change', () => {
  updateSceneButtons();
});
const guarded = (fn) => async () => {
  try {
    await fn();
  } catch (err) {
    console.error(err);
    setStatus('Error:', err?.message || String(err), 'err');
  }
};
$('scene-save-as').addEventListener('click', guarded(sceneSaveAs));
$('scene-update').addEventListener('click', guarded(sceneUpdate));
$('scene-load').addEventListener('click', guarded(sceneLoad));
$('scene-rename').addEventListener('click', guarded(sceneRename));
$('scene-duplicate').addEventListener('click', guarded(sceneDuplicate));
$('scene-delete').addEventListener('click', guarded(sceneDelete));
$('scene-export').addEventListener('click', guarded(async () => sceneExport()));
$('scene-import').addEventListener('click', () => $('scene-import-file').click());
$('scene-import-file').addEventListener('change', async (ev) => {
  const file = ev.target.files?.[0];
  ev.target.value = '';
  try {
    await sceneImport(file);
  } catch (err) {
    setStatus('Import failed:', err?.message || String(err), 'err');
  }
});

window.addEventListener('beforeunload', () => {
  saveAutosave(snapshot());
});

function decodeBase64Utf8(raw) {
  let text = String(raw || '').trim().replace(/ /g, '+').replace(/-/g, '+').replace(/_/g, '/');
  const pad = text.length % 4;
  if (pad) text += '='.repeat(4 - pad);
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function jobIdFromLink() {
  const encoded = new URLSearchParams(location.search).get('job') || new URLSearchParams(location.search).get('data');
  if (!encoded) return '';
  const plain = String(encoded).trim();
  if (/^job_[\w-]+$/.test(plain)) return plain;
  let text = '';
  try {
    text = decodeBase64Utf8(plain).trim();
  } catch {
    throw new Error('Job link is not valid base64');
  }
  if (!text) throw new Error('Job link is empty');
  if (text.startsWith('{')) {
    let raw;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new Error('Job link is not valid base64 JSON');
    }
    const id = String(raw?.custom?.jobId ?? raw?.jobId ?? '').trim();
    if (!id) throw new Error('Job link has no job id');
    return id;
  }
  return text.replace(/^["']|["']$/g, '').trim();
}

function firstJobRecord(data) {
  if (Array.isArray(data)) return data[0] || null;
  const candidate = data?.data ?? data?.records ?? data?.result ?? data?.results ?? data;
  if (Array.isArray(candidate)) return candidate[0] || null;
  if (candidate && typeof candidate === 'object') {
    for (const key of ['records', 'data', 'items', 'results']) {
      if (Array.isArray(candidate[key])) return candidate[key][0] || null;
    }
    if (candidate.jobId) return candidate;
  }
  return null;
}

function recordEditMode(raw) {
  const value = raw?.edit_mode ?? raw?.editMode;
  if (value === false || value === 'false') return false;
  if (value === true || value === 'true') return true;
  return true;
}

function jobFromRecord(raw, jobId) {
  const list = Array.isArray(raw?.character) ? raw.character : Array.isArray(raw?.characters) ? raw.characters : [];
  const count = clampCount(Number(raw?.characters_count) || list.length || 1);
  if (list.length < count) throw new Error(`Job has ${list.length} characters, expected ${count}`);
  const characters = list.slice(0, count).map((item) => ({
    model: String(item?.model || item?.modelName || item?.modelId || '').trim(),
    videoUrl: String(item?.videoUrl || item?.video_url || '').trim(),
    audioRef: String(item?.audio_ref || item?.audioRef || '').trim(),
    config: String(item?.config || '').trim(),
  }));
  characters.forEach((item, i) => {
    if (!item.videoUrl) throw new Error(`Character ${i + 1} is missing videoUrl`);
  });
  const script = String(raw?.script || '');
  if (!script.trim()) throw new Error('Job script is empty');
  return {
    jobId: String(raw?.jobId || jobId || '').trim(),
    count,
    characters,
    script,
    editMode: recordEditMode(raw),
    webhook: String(raw?.webhookUrl || raw?.webhook || '').trim(),
    device: resolveEditDevice(raw?.device || raw?.edit_device || raw?.export_device),
  };
}

async function loadAutoJob() {
  const jobId = jobIdFromLink();
  if (!jobId) return null;
  setStatus('Job:', `Loading ${jobId}…`, 'warn');
  jobLog('lookup', jobId);
  const res = await fetch('https://express.lovetoreads.com/get', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ collection: 'videoautomation', query: { jobId } }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || `Job lookup failed (${res.status})`);
  const record = firstJobRecord(data);
  if (!record) throw new Error(`No job found for ${jobId}`);
  return jobFromRecord(record, jobId);
}

function mediaTypeFor(url, headerType) {
  const clean = String(headerType || '').split(';')[0].trim().toLowerCase();
  if (clean.startsWith('video/') || clean.startsWith('audio/')) return clean;
  const path = String(url || '').split('?')[0].toLowerCase();
  if (path.endsWith('.mp4')) return 'video/mp4';
  if (path.endsWith('.webm')) return 'video/webm';
  if (path.endsWith('.mov')) return 'video/quicktime';
  if (path.endsWith('.wav')) return 'audio/wav';
  if (path.endsWith('.mp3')) return 'audio/mpeg';
  return clean || 'application/octet-stream';
}

async function blobFromResponse(res, url) {
  const headerType = res.headers.get('content-type') || '';
  jobLog('download start', res.headers.get('content-length') || 'unknown size', headerType || 'no type');
  const buf = await res.arrayBuffer();
  const head = new TextDecoder().decode(buf.slice(0, 24)).trim().toLowerCase();
  jobLog('download', `${buf.byteLength} bytes`, headerType || 'no type', url);
  if (head.startsWith('<!doctype') || head.startsWith('<html') || head.startsWith('{') || head.startsWith('<')) {
    throw new Error(`That URL did not return a media file (${headerType || head.slice(0, 24) || 'empty'})`);
  }
  if (buf.byteLength < 1024) throw new Error(`Media file is too small (${buf.byteLength} bytes)`);
  return new Blob([buf], { type: mediaTypeFor(url, headerType) });
}

async function fetchRemoteBlob(url) {
  jobLog('fetch', url);
  try {
    const direct = await fetch(url, { mode: 'cors', credentials: 'omit' });
    jobLog('fetch direct', String(direct.status), direct.headers.get('content-type') || '');
    if (direct.ok) return await blobFromResponse(direct, url);
    jobLog('fetch direct rejected', String(direct.status));
  } catch (err) {
    jobLog('fetch direct failed', err?.message || String(err));
  }
  const proxied = `./api/assets/remote?url=${encodeURIComponent(url)}`;
  const res = await fetch(proxied);
  jobLog('fetch proxy', String(res.status), res.headers.get('content-type') || '');
  if (!res.ok) {
    let message = `Could not load ${url}`;
    try {
      const data = await res.json();
      if (data?.error) message = data.error;
    } catch {
      /* body was not JSON */
    }
    if (res.status === 404) message = `Could not load ${url}. The file URL was blocked, and the dev proxy is not running.`;
    throw new Error(message);
  }
  return blobFromResponse(res, url);
}

function fileNameFromUrl(url, fallback) {
  try {
    return decodeURIComponent(new URL(url).pathname.split('/').pop() || fallback);
  } catch {
    return fallback;
  }
}

function presetLabel(preset) {
  return preset?.settings?.modelName ? `${preset.name} · ${preset.settings.modelName}` : preset?.name || '';
}

function presetMatchesConfig(preset, config) {
  const needle = String(config || '').trim().toLowerCase();
  if (!needle || !preset) return false;
  const label = presetLabel(preset).trim().toLowerCase();
  const name = String(preset.name || '').trim().toLowerCase();
  const id = String(preset.id || '').trim().toLowerCase();
  const tokens = needle.split(/[·|]/).map((part) => part.trim()).filter((part) => part.length > 2);
  if (id === needle || label === needle || name === needle) return true;
  if (tokens.some((token) => token === name || token === id || label.includes(token) || id.includes(token))) return true;
  return label.includes(needle) || needle.includes(name);
}

async function selectLaneConfig(i, config) {
  const needle = String(config || '').trim();
  if (!needle) return;
  const presets = await listCharacterPresets();
  jobLog('configs', presets.map((preset) => presetLabel(preset)).join(' | ') || '(none saved)');
  const preset = presets.find((item) => presetMatchesConfig(item, needle));
  if (!preset) throw new Error(`Config not found for ${laneLabel(i)}: ${config}`);
  const select = laneViews[i]?.cardEl?.querySelector('[data-role="preset"]');
  if (select) {
    select.value = preset.id;
    const option = [...select.options].find((opt) => opt.value === preset.id);
    if (option) option.selected = true;
  }
  jobLog('config selected', laneLabel(i), presetLabel(preset));
  await presetLoad(i, laneViews[i].cardEl);
  jobLog('config loaded', laneLabel(i), scene.lanes[i]?.modelName || preset.name);
}

function modelMatchesQuery(model, query) {
  const needle = String(query || '').trim().toLowerCase();
  if (!needle || !model) return false;
  const name = String(model.name || '').trim().toLowerCase();
  const id = String(model.id || '').trim().toLowerCase();
  if (id === needle || name === needle || `${name} (uploaded)` === needle) return true;
  return needle.length > 2 && (name.includes(needle) || id.includes(needle));
}

async function selectLaneModel(i, query) {
  const needle = String(query || '').trim();
  if (!needle) return;
  if (!models.length) models = await listModels();
  jobLog('models', models.map((model) => model.name).join(' | ') || '(none)');
  const found = models.find((model) => modelMatchesQuery(model, needle));
  if (!found) throw new Error(`Model not found for ${laneLabel(i)}: ${query}`);
  scene.lanes[i].modelId = found.id;
  scene.lanes[i].modelName = found.name;
  fillModelSelect(laneViews[i]?.cardEl?.querySelector('[data-role="model"]'), scene.lanes[i]);
  jobLog('model selected', laneLabel(i), found.name, found.id);
  if (laneViews[i]?.lane.running) {
    await loadLaneModel(i, { initialAutoFit: true, resetPlacement: false });
  }
}

async function applyCloneRef(i, url) {
  jobLog('audio ref', laneLabel(i), url);
  const blob = await fetchRemoteBlob(url);
  const base = fileNameFromUrl(url, 'reference.wav');
  refBlobs[i] = new File([blob], base, { type: blob.type || 'audio/wav' });
  scene.lanes[i].voice.refAudioUrl = url;
  scene.lanes[i].voice.refName = base;
  scene.lanes[i].voice.cloneEnabled = true;
  syncCard(laneViews[i].cardEl, i);
  jobLog('audio ref ready', laneLabel(i), `${blob.size} bytes`);
}

async function attachLaneVideo(i, url) {
  const slot = ensureLaneSource(i);
  const sameOrigin = new URL(url, location.href).origin === location.origin;
  if (slot.url) URL.revokeObjectURL(slot.url);
  slot.url = '';
  slot.name = fileNameFromUrl(url, `character-${i + 1}.mp4`);
  scene.lanes[i].videoName = slot.name;
  slot.video.loop = scene.loopVideo;
  if (sameOrigin) slot.video.removeAttribute('crossorigin');
  else slot.video.crossOrigin = 'anonymous';
  jobLog('video element', laneLabel(i), sameOrigin ? 'same origin' : 'cross origin', url);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`${slot.name} timed out before it could play`));
    }, 30000);
    const cleanup = () => {
      clearTimeout(timer);
      slot.video.removeEventListener('loadeddata', onOk);
      slot.video.removeEventListener('error', onErr);
    };
    const onOk = () => {
      cleanup();
      resolve();
    };
    const onErr = () => {
      cleanup();
      const code = slot.video.error?.code;
      const reason = { 1: 'aborted', 2: 'network', 3: 'decode', 4: 'unsupported' }[code] || 'error';
      reject(new Error(`${slot.name} could not be played from its URL (${reason})`));
    };
    slot.video.addEventListener('loadeddata', onOk);
    slot.video.addEventListener('error', onErr);
    slot.video.src = url;
    if (slot.video.readyState >= 2) onOk();
  });
  updateVideoHint();
  fillVideoCharacterSelect();
  syncPreviewLayout();
  scheduleAutosave();
  updateButtons();
}

async function loadRemoteLaneVideo(i, url) {
  setStatus('Video:', `Loading ${laneLabel(i)}…`, 'warn');
  jobLog('video', laneLabel(i), url);
  try {
    const blob = await fetchRemoteBlob(url);
    const base = fileNameFromUrl(url, `character-${i + 1}.mp4`);
    const file = new File([blob], base, { type: blob.type || 'video/mp4' });
    await loadLaneVideo(i, file);
    jobLog('video ready', laneLabel(i), `${blob.size} bytes`, `${file.type}`);
    return;
  } catch (err) {
    jobLog('video download failed', err?.message || String(err));
  }
  await attachLaneVideo(i, url);
  jobLog('video ready', laneLabel(i), 'played from the remote URL');
}

async function settleFor(label, seconds) {
  for (let left = seconds; left > 0; left -= 1) {
    setStatus(label, `Waiting ${left}s so it can finish rendering…`, 'warn');
    await sleep(1000);
  }
}

function showOutputUrl(path) {
  const box = $('output-url');
  if (!box || !path) return '';
  const href = new URL(String(path).replace(/^\.\//, ''), document.baseURI).href;
  box.hidden = false;
  box.replaceChildren();
  box.append('Video URL: ');
  const link = document.createElement('a');
  link.href = href;
  link.target = '_blank';
  link.rel = 'noopener';
  link.textContent = href;
  box.append(link);
  return href;
}

async function saveJobVideo(blob, jobId, onProgress) {
  const ext = blob.type && blob.type.includes('mp4') ? 'mp4' : 'webm';
  const cleaned = String(jobId || `output-${Date.now()}`)
    .replace(/[^a-zA-Z0-9 _-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80);
  const name = cleaned ? `podcast-${cleaned}` : `output-${Date.now()}`;
  const chunkSize = 1024 * 1024;
  const total = Math.max(1, Math.ceil(blob.size / chunkSize));
  jobLog('upload start', `${Math.round(blob.size / 1000000)} MB`, `${total} parts`);
  let savedUrl = '';
  for (let i = 0; i < total; i++) {
    const piece = blob.slice(i * chunkSize, Math.min(blob.size, (i + 1) * chunkSize));
    const done = i === total - 1 ? '&done=1' : '';
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 60000);
    let res;
    try {
      res = await fetch(
        `./api/assets/outputs?name=${encodeURIComponent(name)}&ext=${ext}&chunk=${i}${done}`,
        {
          method: 'POST',
          headers: { 'X-Recording-Name': name },
          body: piece,
          signal: ctrl.signal,
        }
      );
    } catch (err) {
      if (err?.name === 'AbortError') throw new Error('Saving the video URL timed out. Restart the dev server and export again.');
      throw err;
    } finally {
      clearTimeout(timer);
    }
    let data = {};
    try {
      data = await res.json();
    } catch {
      data = {};
    }
    if (!res.ok) throw new Error(data.error || 'Could not save the video');
    if (typeof onProgress === 'function') onProgress(Math.round(((i + 1) / total) * 100));
    if (data.url) savedUrl = data.url;
  }
  jobLog('upload done', savedUrl || name);
  return savedUrl || `assets/outputs/${name}.${ext}`;
}

async function notifyJobWebhook(webhook, videoUrl, jobId, device) {
  let target;
  try {
    target = new URL(String(webhook || '').trim());
  } catch {
    throw new Error('Invalid webhook URL');
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    throw new Error('Webhook must be http or https');
  }
  const payload = {
    jobId: String(jobId || ''),
    videoUrl,
    video_url: videoUrl,
    device: device || '',
  };
  // The page is https, so the browser blocks a direct call to an http webhook.
  // The site then posts this same body to the webhook URL from the job.
  const deliverViaSite = location.protocol === 'https:' && target.protocol === 'http:';
  const res = await fetch(deliverViaSite ? './api/assets/webhook' : target.href, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(deliverViaSite ? { url: target.href, data: payload } : payload),
  });
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(detail || `Webhook failed (${res.status})`);
  }
}

async function runAutoJob() {
  const job = await loadAutoJob();
  if (!job) {
    jobLog('no job query on this page');
    return;
  }
  jobLogging = true;
  jobLog('start', job.jobId || '(no job id)', `${job.count} characters`, job.editMode ? 'edit' : 'no edit');
  job.characters.forEach((item, i) => {
    jobLog('character', String(i + 1), item.model || '(preset model)', item.videoUrl, item.audioRef || '(no audio ref)', item.config || '(no config)');
  });
  setStatus('Job:', job.jobId ? `Starting ${job.jobId}` : 'Starting', 'warn');
  scene.gapSec = 0;
  const gapEl = $('opt-gap');
  if (gapEl) gapEl.value = '0';
  jobLog('layout', String(job.count));
  if (job.device) {
    scene.edit.device = job.device;
    liveShot.device = job.device;
    useJobDevice = true;
    const deviceEl = $('edit-device');
    if (deviceEl) deviceEl.value = job.device;
    applyDeviceFrame();
    jobLog('device', job.device);
  }
  await applyCount(job.count);
  await refreshPresetSelects();
  for (let i = 0; i < job.characters.length; i++) {
    const item = job.characters[i];
    setStatus('Job:', `${laneLabel(i)}: config, voice, and video`, 'warn');
    jobLog('character setup', laneLabel(i));
    if (item.config) await selectLaneConfig(i, item.config);
    else jobLog('config skipped', laneLabel(i));
    if (item.model) await selectLaneModel(i, item.model);
    else jobLog('model kept', laneLabel(i), scene.lanes[i]?.modelName || scene.lanes[i]?.modelId || '');
    if (item.audioRef) await applyCloneRef(i, item.audioRef);
    else jobLog('audio ref skipped', laneLabel(i));
    await loadRemoteLaneVideo(i, item.videoUrl);
  }
  jobLog('settle', '3s after config and video');
  await settleFor('Config:', 3);
  setStatus('Job:', 'Loading the models…', 'warn');
  jobLog('tracking', 'starting all characters');
  await startTracking();
  laneViews.forEach((view, i) => {
    jobLog('lane', laneLabel(i), view.lane.running ? 'running' : 'stopped', view.lane.modelLoaded ? 'model on' : 'model off');
  });
  if (laneViews.some((view) => !view.lane.running || !view.lane.modelLoaded)) {
    throw new Error('A character model did not finish loading');
  }
  jobLog('settle', '5s so the models can render');
  await settleFor('Models:', 5);
  const paste = $('script-paste');
  if (paste) paste.value = job.script;
  applyPastedScript();
  const spoken = lines.filter((line) => line.text.trim());
  jobLog('script', `${spoken.length} lines`);
  if (!spoken.length) throw new Error('Script has no lines');
  await runGenerate(spoken);
  const failed = spoken.filter((line) => line.status !== 'ready' || !line.blob);
  if (failed.length) throw new Error(`${failed.length} speech line${failed.length === 1 ? '' : 's'} failed`);
  jobLog('speech done', `${spoken.length} lines`);
  if (job.editMode) {
    scene.edit.device = job.device || scene.edit.device;
    scene.edit.options = { captions: true, assets: true, videoEffects: true, camera: true };
    setEditOpen(true);
    setStatus('Job:', 'Planning the edit…', 'warn');
    jobLog('edit', scene.edit.device || 'desktop');
    const plan = await runEditPlan();
    jobLog('edit ready', `${plan?.photos || 0} photos`, plan?.photoError || '');
    if (plan?.photoError && !plan.photos) throw new Error(plan.photoError);
  } else {
    jobLog('edit skipped');
  }
  if (job.jobId) scene.videoName = `podcast-${job.jobId}`;
  setStatus('Job:', 'Exporting high quality…', 'warn');
  jobLog('export', job.device || scene.edit.device || 'stage', 'high quality webm');
  const queue = lines.map((_, i) => i).filter((i) => lines[i]?.status === 'ready' && lines[i].blob);
  const blob = await playSequence(queue, {
    exportRecord: true,
    exportFormat: 'webm',
    exportQuality: 'high',
    download: false,
  });
  if (!blob) throw new Error('Export did not produce a video');
  jobLog('export ready', `${blob.size} bytes`, blob.type || '');
  setStatus('Job:', `Saving the video URL… 0% (${Math.round(blob.size / 1000000)} MB)`, 'warn');
  const saved = await saveJobVideo(blob, job.jobId, (pct) => {
    setStatus('Job:', `Saving the video URL… ${pct}%`, 'warn');
    $('export-status').textContent = `Saving video URL… ${pct}%`;
  });
  const videoUrl = showOutputUrl(saved);
  jobLog('saved', videoUrl);
  let webhookNote = '';
  if (job.webhook) {
    setStatus('Job:', 'Sending the webhook…', 'warn');
    jobLog('webhook', job.webhook);
    try {
      await notifyJobWebhook(job.webhook, videoUrl, job.jobId, job.device);
      webhookNote = ' Webhook sent.';
      jobLog('webhook sent', job.jobId);
    } catch (err) {
      console.error(err);
      webhookNote = ` Webhook failed: ${err.message}`;
      jobLog('webhook failed', err?.message || String(err));
    }
  }
  setStatus('Job finished:', `${videoUrl}${webhookNote}`, webhookNote.includes('failed') ? 'warn' : 'ok');
  jobLog('finished', videoUrl);
  showOutputUrl(saved);
}

async function init() {
  jobLog('init');
  models = await listModels();
  refBlobs = Array.from({ length: scene.count }, () => null);
  syncGlobalControls();
  await rebuildStage();
  renderLines();
  await refreshSceneSelect(getLastSceneId());
  updateButtons();
  setStatus('Step 1:', 'Choose how many characters, then pick one and upload its video', 'warn');
  const setupDrawer = $('setup-drawer');
  if (setupDrawer) setupDrawer.addEventListener('toggle', () => syncPreviewLayout());
  bindEditMode();
  if (typeof ResizeObserver !== 'undefined' && stageWrap) {
    const ro = new ResizeObserver(() => syncPreviewLayout());
    ro.observe(stageWrap);
  }
  window.addEventListener('resize', () => syncPreviewLayout());
  // Live face position + model position, so a character that slips off screen can be seen in numbers.
  setInterval(() => {
    for (const v of laneViews) {
      const el = v.cardEl?.querySelector('[data-f="track"]');
      if (!el) continue;
      el.textContent = v.lane.running
        ? v.lane.trackingReadout()
        : 'Not running. Press Start tracking.';
    }
  }, 250);
  jobLog('init ready');
  runAutoJob().catch((err) => {
    console.error('[podcast-job] failed', err);
    jobLog('failed', err?.message || String(err));
    setStatus('Auto job failed:', err?.message || String(err), 'err');
  });
}

init().catch((err) => {
  console.error(err);
  setStatus('Startup error:', err?.message || String(err), 'err');
});