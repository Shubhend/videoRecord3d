/**
 * One MindAR instance on the **full uploaded video** (no per-panel zoom crop).
 * Split panels each render their own model but share this tracker’s face estimate + camera.
 */
import { MindARThree } from 'mindar-face-three';
import { trackingPixelSize } from './podcastSplitLayout.js';

let gUMPatchChain = Promise.resolve();
function startMindARWithStream(mindar, stream) {
  const run = async () => {
    const media = navigator.mediaDevices;
    const original = media.getUserMedia.bind(media);
    let restored = false;
    const restore = () => {
      if (restored) return;
      restored = true;
      media.getUserMedia = original;
    };
    media.getUserMedia = async () => {
      restore();
      return stream;
    };
    try {
      await mindar.start();
    } finally {
      restore();
    }
  };
  const next = gUMPatchChain.then(run, run);
  gUMPatchChain = next.catch(() => {});
  return next;
}

export class PodcastTrackerHub {
  constructor() {
    this.container = null;
    this.mindar = null;
    this.renderer = null;
    this.scene = null;
    this.camera = null;
    this.faceAnchor = null;
    this.cropCanvas = null;
    this.sourceVideo = null;
    this._feedCanvas = false;
    this._mirror = false;
    this.running = false;
    this.trackingWidth = 0;
    this.trackingHeight = 0;
    this._listeners = new Set();
    /** Which split panel owns the tracked face for video expressions (-1 = none / unknown). */
    this.videoExpressionLane = -1;
    this._laneRects = null;
    this._mirrorVideo = false;
  }

  setLaneLayout(rects, { mirror = false } = {}) {
    this._laneRects = Array.isArray(rects) ? rects.map((r) => ({ ...r })) : null;
    this._mirrorVideo = !!mirror;
    this._updateVideoExpressionLane();
  }

  subscribe(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  _notify() {
    this._updateVideoExpressionLane();
    for (const fn of this._listeners) {
      try {
        fn(this);
      } catch (err) {
        console.warn(err);
      }
    }
  }

  _faceCenterX01() {
    const g = this.faceAnchor?.group;
    if (!g || !this.hasFace()) return null;
    g.updateMatrixWorld(true, false);
    const tx = g.matrix.elements[12];
    let nx = tx * 2.15 + 0.5;
    if (this._mirrorVideo) nx = 1 - nx;
    return Math.max(0, Math.min(1, nx));
  }

  _updateVideoExpressionLane() {
    const rects = this._laneRects;
    if (!rects?.length) {
      this.videoExpressionLane = -1;
      return;
    }
    const nx = this._faceCenterX01();
    if (nx == null) {
      this.videoExpressionLane = -1;
      return;
    }
    let hit = -1;
    for (let i = 0; i < rects.length; i++) {
      const r = rects[i];
      const x0 = Number(r.x) || 0;
      const x1 = x0 + (Number(r.w) || 1);
      if (nx >= x0 && nx <= x1) {
        hit = i;
        break;
      }
    }
    this.videoExpressionLane = hit < 0 && rects.length === 1 ? 0 : hit;
  }

  _drawFullFrame() {
    if (!this._feedCanvas) return;
    const v = this.sourceVideo;
    const c = this.cropCanvas;
    if (!v || !c || !v.videoWidth || v.readyState < 2) return;
    const ctx = c.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    if (this._mirror) {
      ctx.save();
      ctx.translate(c.width, 0);
      ctx.scale(-1, 1);
      ctx.drawImage(v, 0, 0, v.videoWidth, v.videoHeight, 0, 0, c.width, c.height);
      ctx.restore();
    } else {
      ctx.drawImage(v, 0, 0, v.videoWidth, v.videoHeight, 0, 0, c.width, c.height);
    }
  }

  /** Prefer video.captureStream() like face-follow (full resolution, no 30fps canvas cap). */
  _trackingStream(sourceVideo) {
    if (typeof sourceVideo.captureStream === 'function') {
      try {
        const stream = sourceVideo.captureStream();
        if (stream?.getVideoTracks()?.length) return { stream, viaCanvas: false };
      } catch {
        /* canvas fallback */
      }
    }
    const { width, height } = trackingPixelSize(sourceVideo.videoWidth, sourceVideo.videoHeight);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    this.cropCanvas = canvas;
    this._drawFullFrame();
    const stream = canvas.captureStream();
    if (!stream?.getVideoTracks()?.length) throw new Error('Cannot capture full video for tracking');
    return { stream, viaCanvas: true };
  }

  async start(sourceVideo, { mirror = false } = {}) {
    if (this.running) await this.stop();
    if (!sourceVideo?.videoWidth) throw new Error('Upload a video first');

    this.sourceVideo = sourceVideo;
    this._mirror = !!mirror;
    const { width, height } = trackingPixelSize(sourceVideo.videoWidth, sourceVideo.videoHeight);
    this.trackingWidth = width;
    this.trackingHeight = height;

    this.container = document.createElement('div');
    this.container.setAttribute('aria-hidden', 'true');
    this.container.style.cssText = `position:fixed;left:0;top:0;width:${width}px;height:${height}px;overflow:hidden;opacity:0;pointer-events:none;z-index:-1;`;
    document.body.appendChild(this.container);

    const { stream, viaCanvas } = this._trackingStream(sourceVideo);
    this._feedCanvas = viaCanvas;

    const mindar = new MindARThree({
      container: this.container,
      uiLoading: 'no',
      uiScanning: 'no',
      uiError: 'no',
      disableFaceMirror: !mirror,
    });
    this.mindar = mindar;
    ({ renderer: this.renderer, scene: this.scene, camera: this.camera } = mindar);
    this.faceAnchor = mindar.addAnchor(1);
    this.renderer.setPixelRatio(1);

    await startMindARWithStream(mindar, stream);
    mindar.video?.play?.().catch(() => {});

    this.running = true;
    this.renderer.setAnimationLoop(() => {
      if (!this.running) return;
      if (this._feedCanvas) this._drawFullFrame();
      this.renderer.render(this.scene, this.camera);
      this._notify();
    });
  }

  async stop() {
    this.running = false;
    try {
      this.renderer?.setAnimationLoop?.(null);
    } catch {
      /* ignore */
    }
    if (this.mindar) {
      try {
        this.mindar.stop();
      } catch {
        this.mindar.video?.remove();
      }
    }
    if (this.container?.parentNode) this.container.remove();
    this.container = null;
    this.mindar = null;
    this.renderer = null;
    this.scene = null;
    this.camera = null;
    this.faceAnchor = null;
    this.cropCanvas = null;
    this._feedCanvas = false;
    this._listeners.clear();
  }

  getLatestEstimate() {
    return this.mindar?.getLatestEstimate?.() ?? null;
  }

  hasFace() {
    const est = this.getLatestEstimate();
    return !!est?.blendshapes?.categories?.length;
  }

  syncLaneCamera(laneCamera, laneAnchorGroup) {
    if (!this.camera || !laneCamera) return false;

    laneCamera.matrixAutoUpdate = true;
    laneCamera.fov = this.camera.fov;
    laneCamera.near = this.camera.near;
    laneCamera.far = this.camera.far;
    laneCamera.position.copy(this.camera.position);
    laneCamera.quaternion.copy(this.camera.quaternion);
    laneCamera.aspect = this.camera.aspect;
    laneCamera.updateProjectionMatrix();
    laneCamera.updateMatrixWorld(true);

    if (!laneAnchorGroup || !this.faceAnchor?.group) return this.hasFace();
    laneAnchorGroup.visible = true;
    this.faceAnchor.group.updateWorldMatrix(true, false);
    laneAnchorGroup.matrixAutoUpdate = false;
    laneAnchorGroup.matrix.copy(this.faceAnchor.group.matrix);
    laneAnchorGroup.matrixWorldNeedsUpdate = true;
    laneAnchorGroup.updateMatrixWorld(true);
    return this.hasFace();
  }
}