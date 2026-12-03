/**
 * Podcast split page: upload a recorded video, split it into 1..4 character regions, run face
 * tracking + a 3D model per region, generate each character's speech one line at a time
 * (VoxCPM Gradio API) and play the dialogue back with lip-sync.
 */
import { listModels } from './faceFollowModelStore.js';
import { PodcastLane } from './podcastSplitLane.js';
import {
  LAYOUTS,
  clampCount,
  clampRect,
  cropAspect,
  defaultLayoutId,
  isLayoutId,
  layoutIdsForCount,
  layoutRects,
  layoutCells,
  centerRectInCell,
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
const srcVideo = $('src-video');
const cropOverlay = $('crop-overlay');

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
let videoUrl = '';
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

function videoReady() {
  return !!srcVideo.videoWidth && srcVideo.readyState >= 2;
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

/* ------------------------------------------------------------- video/crop */

function renderCropOverlay() {
  cropOverlay.innerHTML = '';
  if (!srcVideo.videoWidth) return;
  scene.rects.forEach((rect, i) => {
    const box = document.createElement('div');
    box.className = 'crop-box';
    box.style.setProperty('--lane-color', laneColor(i));
    box.style.left = `${rect.x * 100}%`;
    box.style.top = `${rect.y * 100}%`;
    box.style.width = `${rect.w * 100}%`;
    box.style.height = `${rect.h * 100}%`;
    const tag = document.createElement('span');
    tag.textContent = laneLabel(i);
    box.appendChild(tag);
    cropOverlay.appendChild(box);
  });
}

function updateVideoHint() {
  const hint = $('video-hint');
  if (srcVideo.videoWidth) {
    hint.textContent = `${scene.videoName || 'video'} · ${srcVideo.videoWidth}x${srcVideo.videoHeight} · ${formatSeconds(srcVideo.duration)}`;
  } else if (scene.videoName) {
    hint.textContent = `Scene was saved with "${scene.videoName}" — upload it again.`;
  } else {
    hint.textContent = 'No video loaded.';
  }
}

function updateCellAspect(i) {
  const view = laneViews[i];
  if (!view) return;
  view.cellEl.style.setProperty('--ar', String(cropAspect(scene.rects[i], srcVideo.videoWidth, srcVideo.videoHeight)));
}

function updateStageAspect() {
  const layout = LAYOUTS[scene.layoutId] ?? LAYOUTS.full;
  const rows = Math.ceil(scene.count / layout.cols);
  stageEl.style.setProperty('--rows', String(rows));
  const ar0 =
    srcVideo.videoWidth > 0
      ? cropAspect(scene.rects[0], srcVideo.videoWidth, srcVideo.videoHeight)
      : 1;
  const gridAspect = (layout.cols * ar0) / rows;
  laneViews.forEach((_, i) => updateCellAspect(i));

  const pad = 16;
  const availW = Math.max(120, (stageWrap?.clientWidth ?? 0) - pad);
  const availH = Math.max(120, (stageWrap?.clientHeight ?? 0) - pad);
  if (!availW || !availH || !srcVideo.videoWidth) {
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
  document.body.classList.toggle('video-loaded', !!srcVideo.videoWidth);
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
  const hasVideo = !!srcVideo.videoWidth;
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
  renderCropOverlay();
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
      <summary>Crop (% of video)</summary>
      <div class="grid2" style="margin-top:6px">
        <div class="num-row"><label>X</label><input type="number" data-crop="x" min="0" max="95" step="1" /></div>
        <div class="num-row"><label>Y</label><input type="number" data-crop="y" min="0" max="95" step="1" /></div>
        <div class="num-row"><label>Width</label><input type="number" data-crop="w" min="5" max="100" step="1" /></div>
        <div class="num-row"><label>Height</label><input type="number" data-crop="h" min="5" max="100" step="1" /></div>
      </div>
      <div class="btn-row">
        <button type="button" class="secondary" data-act="crop-center">Center face in this panel</button>
      </div>
    </details>

    <details open>
      <summary>Model position and body</summary>
      <div style="margin-top:6px">
        ${checkRow('Follow face (model moves with the head)', 'followFace')}
        <p class="hint">Drag the model on the video panel to move it. Wheel = scale · Alt+wheel = depth · Right-drag = rotate. Same numbers as <a href="face-follow.html" style="color:#6eb5ff">Face follow</a> (try Pos Y ≈ -13).</p>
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

    <details open>
      <summary>Tracking direction and sensitivity</summary>
      <div style="margin-top:6px">
        <p class="hint">If the model moves the opposite way to your head, press <b>Flip left / right</b> (or tick the boxes below). Works live while tracking.</p>
        <div class="btn-row">
          <button type="button" class="secondary" data-act="tracking-flip-x">Flip left / right</button>
          <button type="button" class="secondary" data-act="tracking-reset">Reset tracking</button>
        </div>
        ${checkRow('Invert move left / right', 'tracking.invertX')}
        ${checkRow('Invert move up / down', 'tracking.invertY')}
        ${checkRow('Invert head turn (yaw)', 'tracking.invertYaw')}
        ${checkRow('Invert head nod (pitch)', 'tracking.invertPitch')}
        ${checkRow('Invert head tilt (roll)', 'tracking.invertRoll')}
        ${numRow('Move sensitivity', 'tracking.moveGain', 0, 4, 0.05)}
        ${numRow('Rotation sensitivity', 'tracking.rotGain', 0, 3, 0.05)}
        ${numRow('Smoothing (0 = raw)', 'tracking.smoothing', 0, 0.95, 0.05)}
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

/** Push current settings into the card's inputs. */
function syncCard(card, i) {
  const settings = scene.lanes[i];
  card.querySelectorAll('[data-path]').forEach((el) => {
    const v = getByPath(settings, el.dataset.path);
    if (el.type === 'checkbox') el.checked = !!v;
    else el.value = v ?? '';
  });
  const rect = scene.rects[i];
  card.querySelectorAll('[data-crop]').forEach((el) => {
    el.value = String(Math.round(rect[el.dataset.crop] * 1000) / 10);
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
      if (!setByPath(scene.lanes[i], el.dataset.path, value)) return;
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

    if (el.dataset.crop) {
      const pct = Number(el.value);
      if (el.value === '' || !Number.isFinite(pct)) return;
      const rect = { ...scene.rects[i], [el.dataset.crop]: pct / 100 };
      scene.rects[i] = clampRect(rect);
      renderCropOverlay();
      if (ev.type === 'change') {
        syncCard(card, i);
        syncPreviewLayout();
        restartLane(i);
        scheduleAutosave();
      }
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
  renderCropOverlay();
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
      case 'crop-center': {
        const cells = layoutCells(scene.layoutId);
        scene.rects[i] = centerRectInCell(cells[i] ?? scene.rects[i]);
        syncCard(card, i);
        renderCropOverlay();
        syncPreviewLayout();
        scheduleAutosave();
        restartLane(i);
        break;
      }
      case 'reset-placement': {
        Object.assign(scene.lanes[i].placement, { ...PODCAST_DEFAULT_PLACEMENT });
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
  if (framePumpOn || !srcVideo.requestVideoFrameCallback) return;
  framePumpOn = true;
  const tick = () => {
    if (!tracking) {
      framePumpOn = false;
      return;
    }
    laneViews.forEach((v) => v.lane.drawCropFrame());
    srcVideo.requestVideoFrameCallback(tick);
  };
  srcVideo.requestVideoFrameCallback(tick);
}

function ensureTrackingVideo() {
  if (!videoReady()) return;
  srcVideo.muted = true;
  const play = srcVideo.play();
  if (play && typeof play.catch === 'function') play.catch(() => {});
}

/** Lanes that must reset their placement the next time they start (after a Manual/Tracking mode switch). */
const pendingPlacementReset = new Set();

async function startLane(i) {
  const view = laneViews[i];
  if (!view) return;
  if (!videoReady()) throw new Error('Upload a video first');
  const manual = !!scene.manualMode;
  // Manual mode leaves the video alone: you decide when it plays (Play video button).
  if (!manual) ensureTrackingVideo();
  setLaneState(i, manual ? 'Starting…' : 'Starting tracking…');
  try {
    await view.lane.start({
      sourceVideo: srcVideo,
      displayRect: scene.rects[i],
      mirror: scene.mirror,
      hub: null,
      manual,
    });
  } catch (err) {
    setLaneState(i, `Tracking failed: ${err?.message || err} — try Manual mode`);
    throw err;
  }
  tracking = true;
  syncPreviewLayout();
  updateButtons();
  view.lane.fitLaneViewport();
  pumpFrames();
  // After switching Manual <-> Tracking the old placement numbers use other units: start from that mode's default.
  const resetPlacement = pendingPlacementReset.delete(i);
  await loadLaneModel(i, { initialAutoFit: true, resetPlacement });
  if (manual) {
    setLaneState(i, `Manual · ${scene.lanes[i].modelName || 'model'} — drag it on the panel to place`);
    return;
  }
  if (scene.lanes[i].followFace) {
    setLaneState(i, 'Detecting face…');
    const found = await view.lane.waitForFaceDetected(8000);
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
    const source = await view.lane.loadModel({ initialAutoFit, resetPlacement });
    if (!source) return;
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
    throw err;
  }
}

async function startTracking() {
  if (!videoReady()) {
    setStatus('Step 1:', 'Upload a video first', 'warn');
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
  lines.forEach((l) => {
    l.lane = Math.min(l.lane, n - 1);
  });
  fillLayoutSelect();
  await rebuildStage();
  renderLines();
  scheduleAutosave();
  if (wasTracking && videoReady()) await startTracking();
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

function resetCrops() {
  scene.rects = layoutRects(scene.layoutId);
  laneViews.forEach((v, i) => syncCard(v.cardEl, i));
  syncPreviewLayout();
  renderCropOverlay();
  scene.rects.forEach((_, i) => restartLane(i));
  scheduleAutosave();
}

/** Push the scene's global values into the side-panel controls. */
function syncGlobalControls() {
  $('sel-count').value = String(scene.count);
  fillLayoutSelect();
  $('opt-loop').checked = scene.loopVideo;
  $('opt-play-video').checked = scene.playVideo;
  $('opt-mirror').checked = scene.mirror;
  $('opt-manual').checked = scene.manualMode;
  $('opt-gap').value = String(scene.gapSec);
  $('api-base').value = scene.apiBase;
  srcVideo.loop = scene.loopVideo;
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
    const u = new URL(raw, location.href);
    const sameSite = location.hostname === 'video.lovetoreads.com';
    if (!sameSite && u.hostname === 'video.lovetoreads.com') {
      return `/ref-audio-proxy${u.pathname}${u.search}`;
    }
    return u.href;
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

async function generateLine(line, signal, cache) {
  const text = line.text.trim();
  if (!text) throw new Error('Line is empty');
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
}

/** Generate the given lines strictly one after another. */
async function runGenerate(targets) {
  if (genAbort || !targets.length) return;
  flushVoiceFromCards();
  genAbort = new AbortController();
  const { signal } = genAbort;
  const cache = new Map();
  updateButtons();
  setStatus('Generating:', `${targets.length} line${targets.length === 1 ? '' : 's'}, one at a time`, 'warn');

  let ok = 0;
  let failed = 0;
  let cancelled = false;
  for (const line of targets) {
    if (signal.aborted) {
      cancelled = true;
      break;
    }
    const prev = { status: line.status, blob: line.blob, duration: line.duration };
    line.status = 'generating';
    line.error = '';
    patchRow(line);
    updateSummary();
    try {
      await generateLine(line, signal, cache);
      line.status = 'ready';
      ok += 1;
      if (signal.aborted) break;
      if (targets.indexOf(line) < targets.length - 1) await sleep(2000);
    } catch (err) {
      if (signal.aborted) {
        Object.assign(line, prev);
        cancelled = true;
      } else {
        line.status = 'error';
        line.error = err?.message || String(err);
        line.blob = null;
        line.duration = 0;
        failed += 1;
      }
    }
    patchRow(line);
    updateSummary();
    if (cancelled) break;
  }

  genAbort = null;
  updateButtons();
  lines.forEach((l) => patchRow(l));
  if (cancelled) setStatus('Cancelled.', `${ok} generated before cancel`, 'warn');
  else if (failed) setStatus('Generation finished:', `${ok} ready, ${failed} failed (use Retry failed)`, 'err');
  else setStatus('Generation finished:', `${ok} line${ok === 1 ? '' : 's'} ready — press Play all`, 'ok');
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

async function playSequence(indices, { exportRecord = false, exportFormat = 'mp4' } = {}) {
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
  if (exportRecord) {
    const layout = LAYOUTS[scene.layoutId] ?? LAYOUTS.full;
    stageRecorder = new PodcastStageRecorder({ format: exportFormat === 'webm' ? 'webm' : 'mp4' });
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

  if (scene.playVideo && videoReady()) {
    srcVideo.currentTime = 0;
    srcVideo.play().catch(() => {});
  }

  try {
    while (play.pos < queue.length && !play.cancel) {
      const line = lines[queue[play.pos]];
      const view = laneViews[line.lane];
      play.laneIndex = line.lane;
      markCurrentRow(line);
      setSpeakingCell(line.lane);
      setLanesDialogueSpeaker(line.lane);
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
        const blob = await stageRecorder.stop();
        if (blob) {
          const base = safeFileName(
            scene.videoName?.replace(/\.[^.]+$/, '') || 'podcast-split',
            'podcast-split'
          );
          stageRecorder.download(blob, base);
          const ext = stageRecorder.format === 'webm' || blob.type.includes('webm') ? 'webm' : 'mp4';
          setStatus('Export saved:', `${base}.${ext}`, 'ok');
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
    if (scene.playVideo) srcVideo.pause();
    $('play-status').textContent = play.cancel ? 'Stopped' : 'Finished';
    updateButtons();
  }
}

async function exportDialogueVideo(format = 'mp4') {
  const queue = lines.map((_, i) => i).filter((i) => lines[i]?.status === 'ready' && lines[i].blob);
  if (!queue.length) {
    setStatus('Export:', 'generate audio for at least one script line first', 'warn');
    return;
  }
  await playSequence(queue, { exportRecord: true, exportFormat: format });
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
    if (scene.playVideo) srcVideo.play().catch(() => {});
    await view?.lane.resumeAudio();
  } else {
    play.paused = true;
    view?.lane.pauseAudio();
    if (scene.playVideo) srcVideo.pause();
  }
  updateButtons();
}

function skip(delta) {
  if (!play.running) return;
  play.paused = false;
  if (scene.playVideo) srcVideo.play().catch(() => {});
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
    if (presets.some((p) => p.id === prev)) select.value = prev;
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
  Object.keys(cur).forEach((k) => delete cur[k]);
  Object.assign(cur, next);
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

async function applyScene(next, blobs = []) {
  const wasTracking = tracking;
  if (tracking) await stopTracking();
  scene = normalizeScene(next);
  refBlobs = Array.from({ length: scene.count }, (_, i) => blobs[i] ?? null);
  lines = scene.lines.map(toRuntimeLine);
  syncGlobalControls();
  await rebuildStage();
  renderLines();
  scheduleAutosave();
  if (wasTracking && videoReady()) await startTracking();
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
  setStatus('Loaded:', `scene "${rec.name}"${videoReady() ? '' : ' — upload the video to continue'}`, 'ok');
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
  const ready = videoReady();
  const generating = genAbort !== null;
  const readyLines = lines.filter((l) => l.status === 'ready').length;

  $('btn-start').disabled = !ready || tracking;
  $('btn-stop').disabled = !tracking;
  laneViews.forEach((v) => {
    const running = v.lane.running;
    v.cardEl.querySelector('[data-act="lane-start"]').disabled = !ready || running;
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
  $('btn-pause').disabled = !play.running;
  $('btn-pause').textContent = play.paused ? 'Resume' : 'Pause';
  $('btn-stop-play').disabled = !play.running;
  $('btn-prev').disabled = !play.running;
  $('btn-next').disabled = !play.running;
  lines.forEach((l) => patchRow(l));
}

/* --------------------------------------------------------------- wiring */

$('video-file').addEventListener('change', async (ev) => {
  const file = ev.target.files?.[0];
  if (!file) return;
  if (tracking) await stopTracking();
  if (videoUrl) URL.revokeObjectURL(videoUrl);
  videoUrl = URL.createObjectURL(file);
  scene.videoName = file.name;
  srcVideo.src = videoUrl;
  srcVideo.loop = scene.loopVideo;
  setStatus('Loading video…', file.name, 'warn');
  scheduleAutosave();
});

srcVideo.addEventListener('loadedmetadata', async () => {
  updateVideoHint();
  await rebuildStage();
  setStatus('Step 2/3:', 'choose characters + layout, then start tracking', 'ok');
});

/** Keep each lane's crop in sync while the source video plays during tracking. */
srcVideo.addEventListener('play', () => {
  if (!tracking) return;
  laneViews.forEach((v) => v.lane.drawCropFrame());
});
srcVideo.addEventListener('seeked', () => {
  laneViews.forEach((v) => v.lane.drawCropFrame());
});

srcVideo.addEventListener('error', () => {
  setStatus('Video error:', 'this file could not be played in the browser', 'err');
});

$('sel-count').addEventListener('change', (ev) => applyCount(Number(ev.target.value)));
$('sel-layout').addEventListener('change', (ev) => applyCount(scene.count, ev.target.value));
$('btn-reset-crops').addEventListener('click', resetCrops);
$('btn-start').addEventListener('click', startTracking);
$('btn-stop').addEventListener('click', stopTracking);

$('opt-loop').addEventListener('change', (ev) => {
  scene.loopVideo = ev.target.checked;
  srcVideo.loop = scene.loopVideo;
  scheduleAutosave();
});
$('opt-play-video').addEventListener('change', (ev) => {
  scene.playVideo = ev.target.checked;
  scheduleAutosave();
});
$('opt-mirror').addEventListener('change', (ev) => {
  scene.mirror = ev.target.checked;
  scheduleAutosave();
  restartAllLanes();
});
$('opt-manual').addEventListener('change', (ev) => {
  scene.manualMode = ev.target.checked;
  scene.lanes.forEach((_, i) => pendingPlacementReset.add(i));
  scheduleAutosave();
  restartAllLanes();
});

/* Stage view controls: video play/pause, model-only canvas, full screen. */
function updateStageControls() {
  const ready = !!srcVideo.videoWidth;
  const vBtn = $('btn-stage-video');
  vBtn.disabled = !ready;
  vBtn.textContent = srcVideo.paused ? 'Play video' : 'Pause video';
  const modelOnly = document.body.classList.contains('model-only');
  const mBtn = $('btn-stage-modelonly');
  mBtn.setAttribute('aria-pressed', String(modelOnly));
  mBtn.textContent = modelOnly ? 'Show video' : 'Model only';
  $('btn-stage-full').textContent = document.fullscreenElement === stageWrap ? 'Exit full screen' : 'Full screen';
}

$('btn-stage-video').addEventListener('click', () => {
  if (!videoReady()) return;
  if (srcVideo.paused) {
    srcVideo.muted = true;
    const p = srcVideo.play();
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } else {
    srcVideo.pause();
  }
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
['play', 'pause', 'loadedmetadata', 'emptied'].forEach((name) => srcVideo.addEventListener(name, updateStageControls));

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

async function init() {
  models = await listModels();
  refBlobs = Array.from({ length: scene.count }, () => null);
  syncGlobalControls();
  await rebuildStage();
  renderLines();
  await refreshSceneSelect(getLastSceneId());
  updateButtons();
  setStatus('Step 1:', 'Upload a video', 'warn');
  const setupDrawer = $('setup-drawer');
  if (setupDrawer) setupDrawer.addEventListener('toggle', () => syncPreviewLayout());
  if (typeof ResizeObserver !== 'undefined' && stageWrap) {
    const ro = new ResizeObserver(() => syncPreviewLayout());
    ro.observe(stageWrap);
  }
  window.addEventListener('resize', () => syncPreviewLayout());
}

init().catch((err) => {
  console.error(err);
  setStatus('Startup error:', err?.message || String(err), 'err');
});