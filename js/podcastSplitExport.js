/**
 * Record the podcast split stage (video crops + 3D models) with dialogue audio.
 */
import {
  pickRecordMime,
  ensureMp4Blob,
  downloadFaceVideo,
} from './faceFollowMp4Export.js';
import { deviceSize, paintEditOverlays } from './podcastSplitEditCatalog.js';
import { cropSourceRect } from './podcastSplitLayout.js';

const DEFAULT_EXPORT_WIDTH = 1280;
const EXPORT_FPS = 30;
const BITRATE_MP4 = { video: 4_000_000, audio: 128_000 };
const BITRATE_WEBM_HQ = { video: 6_000_000, audio: 128_000 };

function cellBox(x, y, w, h) {
  return { x, y, w, h };
}

/** On a tall phone frame, a top or bottom photo keeps the other half for the full character. */
function characterBox(box, cue, portrait) {
  const pos = cue?.overlay?.kind === 'image' ? cue.overlay.position : '';
  if (!portrait || (pos !== 'top-half' && pos !== 'bottom-half')) return box;
  const h = box.h / 2;
  if (pos === 'top-half') return { x: box.x, y: box.y + h, w: box.w, h };
  return { x: box.x, y: box.y, w: box.w, h };
}

/** Fit or cover `src` inside `box`, centered. */
function placedRect(srcW, srcH, box, mode) {
  const sw = Math.max(1, srcW);
  const sh = Math.max(1, srcH);
  const scale = mode === 'cover' ? Math.max(box.w / sw, box.h / sh) : Math.min(box.w / sw, box.h / sh);
  const w = sw * scale;
  const h = sh * scale;
  return { x: box.x + (box.w - w) / 2, y: box.y + (box.h - h) / 2, w, h };
}

function videoSample(lane) {
  const video = lane?.sourceVideo;
  if (!video?.videoWidth || !video.videoHeight) return null;
  const rect = lane.displayRect ?? lane.rect;
  const sample = rect ? cropSourceRect(rect, video.videoWidth, video.videoHeight) : {
    sx: 0, sy: 0, sw: video.videoWidth, sh: video.videoHeight,
  };
  if (!(sample.sw > 2) || !(sample.sh > 2)) return null;
  return { video, ...sample };
}

export class PodcastStageRecorder {
  /**
   * @param {{ format?: 'mp4'|'webm' }} [opts]
   */
  constructor(opts = {}) {
    this.format = opts.format === 'webm' ? 'webm' : 'mp4';
    this.quality = opts.quality === 'high' ? 'high' : 'standard';
    this.canvas = document.createElement('canvas');
    this.ctx = this.canvas.getContext('2d', { alpha: false });
    this.recorder = null;
    this.chunks = [];
    this._raf = 0;
    this._videoTrack = null;
    this._pushFrames = false;
    this._nextFrameAt = 0;
    this._mixCtx = null;
    this._mixDest = null;
    this._silentOsc = null;
    this._lineSource = null;
    this._mime = 'video/webm';
    this.state = 'idle';
  }

  static supported() {
    return (
      typeof MediaRecorder !== 'undefined' &&
      typeof HTMLCanvasElement.prototype.captureStream === 'function'
    );
  }

  async _ensureMixAudio() {
    if (this._mixDest) return this._mixDest;
    const ctx = new AudioContext();
    const dest = ctx.createMediaStreamDestination();
    const osc = ctx.createConstantSource();
    osc.offset.value = 0.0001;
    osc.connect(dest);
    osc.start();
    this._mixCtx = ctx;
    this._mixDest = dest;
    this._silentOsc = osc;
    if (ctx.state === 'suspended') await ctx.resume();
    return dest;
  }

  _stopLineAudio() {
    if (!this._lineSource) return;
    try {
      this._lineSource.onended = null;
      this._lineSource.stop();
    } catch {
      /* ignore */
    }
    try {
      this._lineSource.disconnect();
    } catch {
      /* ignore */
    }
    this._lineSource = null;
  }

  /**
   * Play one script line into the export audio bus (same timeline as lane lip-sync).
   * @param {Blob} blob
   */
  async playLineAudio(blob) {
    if (!blob?.size) return;
    await this._ensureMixAudio();
    this._stopLineAudio();
    const ctx = this._mixCtx;
    if (ctx.state === 'suspended') await ctx.resume();

    const arrayBuffer = await blob.arrayBuffer();
    const audioBuffer = await ctx.decodeAudioData(arrayBuffer.slice(0));
    return new Promise((resolve, reject) => {
      const src = ctx.createBufferSource();
      src.buffer = audioBuffer;
      src.connect(this._mixDest);
      src.onended = () => {
        this._lineSource = null;
        resolve();
      };
      src.onerror = () => reject(new Error('Export audio playback failed'));
      this._lineSource = src;
      src.start(0);
    });
  }

  /**
   * @param {{ stageEl: HTMLElement, laneViews: Array, cols: number }} opts
   */
  paintFrame({ stageEl, laneViews, cols }) {
    if (!stageEl || !laneViews?.length) return { width: 0, height: 0 };
    const shot = typeof this._editShot === 'function' ? this._editShot() : this._editShot;
    const cue = shot?.cue || null;
    const elapsed = shot?.t0 ? (performance.now() - shot.t0) / 1000 : 0;
    const count = laneViews.length;
    const camera = cue && cue.camera >= 0 && cue.camera < count ? cue.camera : -1;
    const indices = camera >= 0 ? [camera] : laneViews.map((_, i) => i);
    const colCount = camera >= 0 ? 1 : Math.max(1, cols || 1);
    const rows = Math.ceil(indices.length / colCount);
    const size = shot?.device ? deviceSize(shot.device) : null;
    const ar0 = (laneViews[indices[0]]?.cellEl?.clientWidth || 16) / (laneViews[indices[0]]?.cellEl?.clientHeight || 9);
    const exportW = size?.w || DEFAULT_EXPORT_WIDTH;
    const exportH = size?.h || Math.max(2, Math.round((exportW / colCount / (ar0 || 16 / 9)) * rows));
    if (this.canvas.width !== exportW || this.canvas.height !== exportH) {
      this.canvas.width = exportW;
      this.canvas.height = exportH;
    }

    const cellW = Math.floor(exportW / colCount);
    const cellH = Math.floor(exportH / rows);
    const ctx = this.ctx;
    ctx.fillStyle = '#05080c';
    ctx.fillRect(0, 0, exportW, exportH);
    if (cue) paintEditOverlays(ctx, exportW, exportH, cue, shot?.image, elapsed, 'behind');

    const zoom = cue?.effect === 'zoom' ? 1 + Math.min(0.16, elapsed * 0.05) : 1;
    ctx.save();
    if (zoom !== 1) {
      ctx.translate(exportW / 2, exportH / 2);
      ctx.scale(zoom, zoom);
      ctx.translate(-exportW / 2, -exportH / 2);
    }
    indices.forEach((laneIndex, n) => {
      const col = n % colCount;
      const row = Math.floor(n / colCount);
      const x = col * cellW;
      const y = row * cellH;
      const lane = laneViews[laneIndex].lane;
      const bg = lane.bgPreview;
      const gl = lane.renderer?.domElement;
      const box = characterBox(cellBox(x, y, cellW, cellH), cue, exportH > exportW);
      const sample = videoSample(lane);
      const portrait = exportH > exportW && sample;
      ctx.fillStyle = '#000';
      ctx.fillRect(x, y, cellW, cellH);
      const flipVideo = typeof lane.selfieMirror === 'function' ? lane.selfieMirror() : !lane._mirrorFlip;
      const dest = portrait ? placedRect(sample.sw, sample.sh, box, 'contain') : box;
      ctx.save();
      ctx.beginPath();
      ctx.rect(x, y, cellW, cellH);
      ctx.clip();
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      const paintLayer = (source, sx, sy, sw, sh, flip) => {
        ctx.save();
        if (flip) {
          ctx.translate(dest.x + dest.w, dest.y);
          ctx.scale(-1, 1);
          ctx.translate(-dest.x, -dest.y);
        }
        ctx.drawImage(source, sx, sy, sw, sh, dest.x, dest.y, dest.w, dest.h);
        ctx.restore();
      };
      if (portrait) {
        const plate = this._facePlate(sample, gl, lane, flipVideo);
        const cover = placedRect(plate.width, plate.height, box, 'cover');
        const soft = this._softPlate(plate);
        ctx.drawImage(soft, 0, 0, soft.width, soft.height, cover.x - 48, cover.y - 48, cover.w + 96, cover.h + 96);
        ctx.fillStyle = 'rgba(0,0,0,0.28)';
        ctx.fillRect(x, y, cellW, cellH);
        paintLayer(plate, 0, 0, plate.width, plate.height, false);
      } else if (bg?.width > 0) {
        paintLayer(bg, 0, 0, bg.width, bg.height, flipVideo);
      }
      if (gl?.width > 0 && !portrait) {
        if (lane.renderer && lane.scene && lane.camera) lane.renderer.render(lane.scene, lane.camera);
        paintLayer(gl, 0, 0, gl.width, gl.height, false);
      }
      ctx.restore();
    });
    ctx.restore();
    if (cue) paintEditOverlays(ctx, exportW, exportH, cue, shot?.image, elapsed, 'front');
    return { width: exportW, height: exportH };
  }

  /** Video and the 3D face together, so the blurred phone background shows the character too. */
  _facePlate(sample, gl, lane, flipVideo) {
    if (!this._plate) this._plate = document.createElement('canvas');
    const plate = this._plate;
    const w = Math.max(2, Math.round(sample.sw));
    const h = Math.max(2, Math.round(sample.sh));
    if (plate.width !== w || plate.height !== h) {
      plate.width = w;
      plate.height = h;
    }
    const ctx = plate.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    if (flipVideo) {
      ctx.save();
      ctx.translate(w, 0);
      ctx.scale(-1, 1);
      ctx.drawImage(sample.video, sample.sx, sample.sy, sample.sw, sample.sh, 0, 0, w, h);
      ctx.restore();
    } else {
      ctx.drawImage(sample.video, sample.sx, sample.sy, sample.sw, sample.sh, 0, 0, w, h);
    }
    if (gl?.width > 0) {
      if (lane.renderer && lane.scene && lane.camera) lane.renderer.render(lane.scene, lane.camera);
      ctx.drawImage(gl, 0, 0, gl.width, gl.height, 0, 0, w, h);
    }
    return plate;
  }

  /** Small copy of the plate. Scaling it up reads as a blur without a full-frame filter. */
  _softPlate(plate) {
    if (!this._soft) this._soft = document.createElement('canvas');
    const soft = this._soft;
    const w = 64;
    const h = Math.max(2, Math.round((w * plate.height) / Math.max(1, plate.width)));
    if (soft.width !== w || soft.height !== h) {
      soft.width = w;
      soft.height = h;
    }
    const ctx = soft.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(plate, 0, 0, w, h);
    return soft;
  }

  async start({ stageEl, laneViews, cols }) {
    if (!PodcastStageRecorder.supported()) {
      throw new Error('Export is not supported in this browser (MediaRecorder / captureStream).');
    }
    if (this.state !== 'idle') throw new Error('Export already running');

    await this._ensureMixAudio();

    this.paintFrame({ stageEl, laneViews, cols });
    const videoStream = this.canvas.captureStream(EXPORT_FPS);
    this._videoTrack = videoStream.getVideoTracks()[0] || null;
    this._pushFrames = false;
    if (this._videoTrack) this._videoTrack.contentHint = 'motion';
    const mix = this._mixDest;

    const combined = new MediaStream([...videoStream.getVideoTracks()]);
    const audioTrack = mix.stream.getAudioTracks()[0];
    if (audioTrack) combined.addTrack(audioTrack);

    const hasAudio = combined.getAudioTracks().length > 0;
    const preferWebm = this.format === 'webm';
    const mimeType = pickRecordMime(hasAudio, { preferWebm });
    const br = preferWebm ? BITRATE_WEBM_HQ : BITRATE_MP4;
    // A 25 Mbps floor made a 1.5 minute file ~300 MB. The upload then never
    // returned, so no video URL was saved. Keep a full-length file under ~100 MB.
    const pixels = Math.max(1, this.canvas.width * this.canvas.height);
    const cap = this.quality === 'high' ? 8_000_000 : 4_000_000;
    const floor = this.quality === 'high' ? 4_000_000 : 2_000_000;
    const videoBits = Math.round(Math.min(cap, Math.max(floor, Math.min(br.video, pixels * 3))));
    const opts = { videoBitsPerSecond: videoBits };
    if (hasAudio) opts.audioBitsPerSecond = br.audio;
    if (mimeType) opts.mimeType = mimeType;

    this.chunks = [];
    this.recorder = new MediaRecorder(combined, opts);
    this._mime = this.recorder.mimeType || mimeType || 'video/webm';
    this.recorder.ondataavailable = (e) => {
      if (e.data?.size) this.chunks.push(e.data);
    };
    this.recorder.start(500);
    this.state = 'recording';

    const frameMs = 1000 / EXPORT_FPS;
    this._nextFrameAt = performance.now();
    const tick = (now) => {
      if (this.state !== 'recording') return;
      this._raf = requestAnimationFrame(tick);
      if (now + 0.5 < this._nextFrameAt) return;
      const late = now - this._nextFrameAt;
      this._nextFrameAt = late > frameMs ? now + frameMs : this._nextFrameAt + frameMs;
      this.paintFrame({ stageEl, laneViews, cols });
    };
    this._raf = requestAnimationFrame(tick);
  }

  async stop(onConvert) {
    this._onConvert = typeof onConvert === 'function' ? onConvert : null;
    if (this._raf) cancelAnimationFrame(this._raf);
    this._raf = 0;
    this.state = 'idle';
    this._stopLineAudio();

    const recorder = this.recorder;
    const raw = await new Promise((resolve) => {
      const finish = () => {
        const blob = this.chunks.length ? new Blob(this.chunks, { type: this._mime }) : null;
        resolve(blob);
      };
      if (!recorder || recorder.state === 'inactive') {
        finish();
        return;
      }
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        finish();
      };
      // Chrome often never fires onstop for a manual canvas stream once the
      // encoder falls behind. The 500ms slices already hold the video.
      const force = setTimeout(() => {
        try {
          recorder.stream?.getTracks?.().forEach((track) => track.stop());
        } catch {
          /* ignore */
        }
      }, 4000);
      const timer = setTimeout(() => {
        clearTimeout(force);
        done();
      }, 6000);
      recorder.onstop = () => {
        clearTimeout(force);
        clearTimeout(timer);
        done();
      };
      recorder.ondataavailable = (e) => {
        if (e.data?.size) this.chunks.push(e.data);
      };
      try {
        if (recorder.state === 'recording') recorder.requestData();
        recorder.stop();
      } catch {
        clearTimeout(force);
        clearTimeout(timer);
        done();
      }
    });
    this._videoTrack = null;
    this._pushFrames = false;
    this.recorder = null;

    if (this._silentOsc) {
      try {
        this._silentOsc.stop();
      } catch {
        /* ignore */
      }
    }
    if (this._mixCtx) {
      try {
        await this._mixCtx.close();
      } catch {
        /* ignore */
      }
    }
    this._mixCtx = null;
    this._mixDest = null;
    this._silentOsc = null;

    if (!raw) return null;
    if (this.format === 'webm' || raw.type.includes('webm')) {
      return raw;
    }
    return ensureMp4Blob(raw, this._onConvert);
  }

  download(blob, basename = 'podcast-split') {
    downloadFaceVideo(blob, basename);
  }
}