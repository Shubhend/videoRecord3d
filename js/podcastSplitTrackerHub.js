/**
 * One MindAR instance on the **full uploaded video** (no per-panel zoom crop).
 * Split panels each render their own model but share this tracker’s face estimate + camera.
 */
import * as THREE from 'three';
import { MindARThree } from 'mindar-face-three';
import { cropPixelSize } from './podcastSplitLayout.js';

const FULL_RECT = { x: 0, y: 0, w: 1, h: 1 };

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
    this._pump = null;
    this._mirror = false;
    this.running = false;
    this._listeners = new Set();
  }

  subscribe(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  _notify() {
    for (const fn of this._listeners) {
      try {
        fn(this);
      } catch (err) {
        console.warn(err);
      }
    }
  }

  _drawFullFrame() {
    const v = this.sourceVideo;
    const c = this.cropCanvas;
    if (!v || !c || !v.videoWidth || v.readyState < 2) return;
    const ctx = c.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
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

  async start(sourceVideo, { mirror = false } = {}) {
    if (this.running) await this.stop();
    if (!sourceVideo?.videoWidth) throw new Error('Upload a video first');

    this.sourceVideo = sourceVideo;
    this._mirror = !!mirror;

    this.container = document.createElement('div');
    this.container.setAttribute('aria-hidden', 'true');
    this.container.style.cssText =
      'position:fixed;left:0;top:0;width:2px;height:2px;overflow:hidden;opacity:0;pointer-events:none;z-index:-1;';
    document.body.appendChild(this.container);

    const { width, height } = cropPixelSize(FULL_RECT, sourceVideo.videoWidth, sourceVideo.videoHeight);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    this.cropCanvas = canvas;
    this._drawFullFrame();
    this._pump = setInterval(() => this._drawFullFrame(), 33);

    const stream = canvas.captureStream(30);
    if (!stream.getVideoTracks().length) throw new Error('Cannot capture full video for tracking');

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

    await startMindARWithStream(mindar, stream);
    mindar.video?.play?.().catch(() => {});

    this.running = true;
    this.renderer.setAnimationLoop(() => {
      if (!this.running) return;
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
    if (this._pump) clearInterval(this._pump);
    this._pump = null;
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
    this._listeners.clear();
  }

  getLatestEstimate() {
    return this.mindar?.getLatestEstimate?.() ?? null;
  }

  hasFace() {
    const est = this.getLatestEstimate();
    return !!est?.blendshapes?.categories?.length;
  }

  /** Copy MindAR camera + anchor into a lane’s scene. */
  syncLaneCamera(laneCamera, laneAnchorGroup) {
    if (!this.camera || !laneCamera) return;
    const panelAspect = laneCamera.aspect;
    laneCamera.fov = this.camera.fov;
    laneCamera.near = this.camera.near;
    laneCamera.far = this.camera.far;
    laneCamera.position.copy(this.camera.position);
    laneCamera.quaternion.copy(this.camera.quaternion);
    laneCamera.aspect = panelAspect;
    laneCamera.updateProjectionMatrix();
    laneCamera.updateMatrixWorld(true);

    if (!laneAnchorGroup || !this.faceAnchor?.group) return;
    const tracked = this.hasFace();
    laneAnchorGroup.visible = true;
    if (tracked) {
      laneAnchorGroup.matrix.copy(this.faceAnchor.group.matrix);
      laneAnchorGroup.matrixAutoUpdate = false;
    }
    laneAnchorGroup.updateMatrixWorld(true);
    return tracked;
  }
}