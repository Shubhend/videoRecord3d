/**
 * Record the podcast split stage (video crops + 3D models) with dialogue audio.
 */
import {
  pickRecordMime,
  ensureMp4Blob,
  downloadFaceVideo,
} from './faceFollowMp4Export.js';

const DEFAULT_EXPORT_WIDTH = 1280;
const BITRATE_MP4 = { video: 6_000_000, audio: 192_000 };
const BITRATE_WEBM_HQ = { video: 14_000_000, audio: 256_000 };

export class PodcastStageRecorder {
  /**
   * @param {{ format?: 'mp4'|'webm' }} [opts]
   */
  constructor(opts = {}) {
    this.format = opts.format === 'webm' ? 'webm' : 'mp4';
    this.canvas = document.createElement('canvas');
    this.ctx = this.canvas.getContext('2d');
    this.recorder = null;
    this.chunks = [];
    this._raf = 0;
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
    const count = laneViews.length;
    const colCount = Math.max(1, cols || 1);
    const rows = Math.ceil(count / colCount);

    const ars = laneViews.map((v) => {
      const cell = v.cellEl;
      const w = cell?.clientWidth || 1;
      const h = cell?.clientHeight || 1;
      return w / h;
    });
    const ar0 = ars[0] || 16 / 9;
    const exportW = DEFAULT_EXPORT_WIDTH;
    const exportH = Math.max(2, Math.round((exportW / colCount / ar0) * rows));
    if (this.canvas.width !== exportW || this.canvas.height !== exportH) {
      this.canvas.width = exportW;
      this.canvas.height = exportH;
    }

    const cellW = Math.floor(exportW / colCount);
    const cellH = Math.floor(exportH / rows);
    const ctx = this.ctx;
    ctx.fillStyle = '#05080c';
    ctx.fillRect(0, 0, exportW, exportH);

    for (let i = 0; i < count; i++) {
      const col = i % colCount;
      const row = Math.floor(i / colCount);
      const x = col * cellW;
      const y = row * cellH;
      const lane = laneViews[i].lane;
      const bg = lane.bgPreview;
      const gl = lane.renderer?.domElement;
      ctx.fillStyle = '#000';
      ctx.fillRect(x, y, cellW, cellH);
      const flipVideo = typeof lane.selfieMirror === 'function' ? lane.selfieMirror() : !lane._mirrorFlip;
      if (bg?.width > 0) {
        ctx.save();
        if (flipVideo) {
          ctx.translate(x + cellW, y);
          ctx.scale(-1, 1);
          ctx.translate(-x, -y);
        }
        ctx.drawImage(bg, 0, 0, bg.width, bg.height, x, y, cellW, cellH);
        ctx.restore();
      }
      if (gl?.width > 0) {
        if (lane.renderer && lane.scene && lane.camera) {
          lane.renderer.render(lane.scene, lane.camera);
        }
        ctx.drawImage(gl, 0, 0, gl.width, gl.height, x, y, cellW, cellH);
      }
    }
    return { width: exportW, height: exportH };
  }

  async start({ stageEl, laneViews, cols }) {
    if (!PodcastStageRecorder.supported()) {
      throw new Error('Export is not supported in this browser (MediaRecorder / captureStream).');
    }
    if (this.state !== 'idle') throw new Error('Export already running');

    await this._ensureMixAudio();

    this.paintFrame({ stageEl, laneViews, cols });
    const videoStream = this.canvas.captureStream(30);
    const mix = this._mixDest;

    const combined = new MediaStream([...videoStream.getVideoTracks()]);
    const audioTrack = mix.stream.getAudioTracks()[0];
    if (audioTrack) combined.addTrack(audioTrack);

    const hasAudio = combined.getAudioTracks().length > 0;
    const preferWebm = this.format === 'webm';
    const mimeType = pickRecordMime(hasAudio, { preferWebm });
    const br = preferWebm ? BITRATE_WEBM_HQ : BITRATE_MP4;
    const opts = { videoBitsPerSecond: br.video };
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

    const tick = () => {
      if (this.state !== 'recording') return;
      this.paintFrame({ stageEl, laneViews, cols });
      this._raf = requestAnimationFrame(tick);
    };
    this._raf = requestAnimationFrame(tick);
  }

  async stop() {
    if (this._raf) cancelAnimationFrame(this._raf);
    this._raf = 0;
    this._stopLineAudio();

    const raw = await new Promise((resolve) => {
      if (!this.recorder || this.recorder.state === 'inactive') {
        this.state = 'idle';
        return resolve(null);
      }
      this.recorder.onstop = () => {
        const blob = this.chunks.length ? new Blob(this.chunks, { type: this._mime }) : null;
        this.state = 'idle';
        this.recorder = null;
        resolve(blob);
      };
      try {
        this.recorder.stop();
      } catch {
        resolve(null);
      }
    });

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
    return ensureMp4Blob(raw);
  }

  download(blob, basename = 'podcast-split') {
    downloadFaceVideo(blob, basename);
  }
}