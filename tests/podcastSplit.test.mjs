// Run with: node --test tests/podcastSplit.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clampRect,
  cropAspect,
  cropPixelSize,
  trackingPixelSize,
  trackingCropPixelSize,
  defaultLayoutId,
  layoutIdsForCount,
  centerRectInCell,
  layoutCells,
  layoutRects,
} from '../js/podcastSplitLayout.js';
import {
  audioUrlFromComplete,
  buildVoxCpmPayload,
  fileDataFromPath,
  parseSseBuffer,
  isRetryableQueueError,
  resolveTtsBase,
  uploadPathFromResponse,
} from '../js/podcastSplitTts.js';
import {
  DEFAULT_REF_AUDIO_URL,
  laneSensitivities,
  normalizeLaneSettings,
  normalizeScene,
  setByPath,
} from '../js/podcastSplitConfig.js';

test('layout helpers', () => {
  assert.deepEqual(layoutIdsForCount(2), ['cols2', 'rows2']);
  assert.equal(defaultLayoutId(4), 'grid4');
  assert.deepEqual(clampRect({ x: 0.9, y: -1, w: 0.5, h: 2 }), { x: 0.5, y: 0, w: 0.5, h: 1 });
  assert.deepEqual(cropPixelSize({ x: 0, y: 0, w: 0.5, h: 1 }, 1920, 1080), { width: 960, height: 1080 });
  assert.deepEqual(trackingPixelSize(1920, 1080), { width: 1920, height: 1080 });
  assert.deepEqual(trackingCropPixelSize({ x: 0, y: 0, w: 0.5, h: 1 }, 1920, 1080), {
    width: 960,
    height: 1080,
  });
  assert.deepEqual(layoutRects('cols2')[0], layoutCells('cols2')[0]);
  assert.ok(Math.abs(cropAspect({ x: 0, y: 0, w: 0.5, h: 1 }, 1920, 1080) - 0.888) < 0.01);
  const cell = layoutCells('cols2')[0];
  const centered = centerRectInCell(cell);
  assert.ok(centered.x > cell.x && centered.w < cell.w);
  assert.equal(layoutRects('cols2').length, 2);
});

test('VoxCPM payload is the fixed 8-item array', () => {
  assert.deepEqual(buildVoxCpmPayload({ text: 'Hi', prompt: 'calm' }).data, [
    'Hi', 'calm', null, false, '.', 2, false, false,
  ]);
  const ref = fileDataFromPath('/tmp/gradio/a.wav');
  const { data } = buildVoxCpmPayload({
    text: 'Hi', prompt: '', refFile: ref, usePromptText: true, promptText: 'hello', cfg: 3, normalize: true, denoise: true,
  });
  assert.equal(data.length, 8);
  assert.deepEqual(data.slice(2), [ref, true, 'hello', 3, true, true]);
});

test('queue-busy detection', () => {
  assert.equal(
    isRetryableQueueError(new Error('The backend is busy. Please wait for your turn in the queue and try again.')),
    true
  );
  assert.equal(isRetryableQueueError(new Error('Line is empty')), false);
});

test('Gradio upload path extraction', () => {
  assert.equal(uploadPathFromResponse(['/tmp/gradio/x.wav']), '/tmp/gradio/x.wav');
  assert.equal(uploadPathFromResponse([{ path: '/tmp/a.wav' }]), '/tmp/a.wav');
  assert.equal(uploadPathFromResponse([]), null);
});

test('SSE parsing and audio url extraction', () => {
  let r = parseSseBuffer('event: generating\ndata: ""\n\nevent: comp');
  assert.equal(r.events.length, 1);
  assert.equal(r.events[0].event, 'generating');
  r = parseSseBuffer(`${r.rest}lete\r\ndata: [{"path":"/tmp/x.wav"}]\r\n\r\n`);
  assert.equal(r.events[0].event, 'complete');
  assert.equal(audioUrlFromComplete(r.events[0].data, 'https://h'), 'https://h/gradio_api/file=/tmp/x.wav');
  assert.equal(audioUrlFromComplete('[{"url":"https://h/f.wav"}]', 'https://h'), 'https://h/f.wav');
  assert.throws(() => audioUrlFromComplete('null', 'b'));
  assert.equal(resolveTtsBase('/tts-proxy/'), '/tts-proxy');
});

test('scene and lane normalisation', () => {
  const scene = normalizeScene({ count: 3, layoutId: 'cols2', lines: [{ lane: 9, text: 'x' }] });
  assert.equal(scene.manualMode, false);
  assert.equal(normalizeScene({ manualMode: true }).manualMode, true);
  assert.equal(scene.layoutId, 'cols3');
  assert.equal(scene.rects.length, 3);
  assert.equal(scene.lanes.length, 3);
  assert.equal(scene.lines[0].lane, 2);

  const lane = normalizeLaneSettings({ placement: { posX: 'bad' }, voice: { cfg: 99 } }, 0);
  assert.equal(lane.placement.posX, 0.025);
  assert.equal(lane.voice.cfg, 5);
  assert.equal(lane.voice.refAudioUrl, DEFAULT_REF_AUDIO_URL);
  assert.equal(lane.voice.cloneEnabled, true);
  const withUrlNoClone = normalizeLaneSettings({ voice: { cloneEnabled: false, refAudioUrl: 'https://ex/a.wav' } }, 0);
  assert.equal(withUrlNoClone.voice.cloneEnabled, true);
  assert.equal(lane.tracking.invertX, false);
  assert.equal(lane.tracking.moveGain, 1);
  const trk = normalizeLaneSettings({ tracking: { invertX: false, moveGain: 99, smoothing: -1 } }, 0);
  assert.equal(trk.tracking.invertX, false);
  assert.equal(trk.tracking.moveGain, 4);
  assert.equal(trk.tracking.smoothing, 0);
  assert.equal(setByPath(lane, 'tracking.invertX', false), true);
  assert.equal(setByPath(lane, 'placement.posX', 1), true);
  assert.equal(setByPath(lane, '__proto__.x', 1), false);
  assert.equal(setByPath(lane, 'placement.nope', 1), false);
});

test('per-character facial overrides', () => {
  const s = laneSensitivities({ override: true, mouth: 2, audioLipSync: 2, enabledAudioLipSync: true });
  assert.equal(s.audioLipSyncMultiplier, 4);
});
