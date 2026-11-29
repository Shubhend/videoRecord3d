/**
 * Podcast split: one character "lane".
 * Crops a region of the uploaded video onto a canvas, feeds that stream to MindAR,
 * and overlays a VRM/GLB on the face anchor (same placement model as face-follow).
 */
import * as THREE from 'three';
import { MindARThree } from 'mindar-face-three';
import { buildExprSettingsFromApp } from './faceFollowAppSettings.js';
import { FaceAvatar } from './faceFollowAvatar.js';
import { AudioLipSync } from './faceFollowAudioLip.js';
import { getModelSource } from './faceFollowModelStore.js';
import { attachModelLikeBlender } from './faceFollowAlign.js';
import { DEFAULT_PLACEMENT } from './faceFollowMindarShared.js';
import {
  PODCAST_DEFAULT_PLACEMENT,
  PODCAST_VISIBLE_PLACEMENT,
  HUB_PLACEMENT_UNIT,
  HUB_OVERLAY_DEPTH,
} from './podcastSplitConfig.js';
import { cropSourceRect, trackingCropPixelSize } from './podcastSplitLayout.js';
import { laneSensitivities, laneTrackingLerp } from './podcastSplitConfig.js';
import { PodcastLanePlacementDrag } from './podcastSplitLaneDrag.js';

/** Distance (m) from MindAR camera when pinning the anchor (non-hub lanes only). */
/**
 * MindAR's face camera works in cm-like units (near plane = 1). Overlay poses are authored in metres
 * (like the manual hub overlay) and scaled by this so they sit well beyond the near plane.
 */
const FALLBACK_UNIT_SCALE = 100;
/** Frames the tracked anchor may sit outside the panel before the model falls back to a centred pose. */
const OFF_VIEW_FRAMES = 20;
/** Target head size (m) in hub overlay after auto-fit. */
const HUB_TARGET_HEAD_SIZE = 0.32;

const HEAD_NAME_RE =
  /face|head|eye|teeth|brow|lash|mouth|tongue|ear|pupil|iris|sclera|lip|nose|cheek|facial|tooth|gem|piercing|mask/i;
const HAIR_NAME_RE = /hair|bang|fringe|eyebrow|eyelash/i;
const BODY_NAME_RE =
  /body|torso|shirt|pants|skirt|dress|coat|jacket|sleeve|waist|chest|bra|outfit|cloth|wear|uniform|suit|acc_body/i;
const ARM_NAME_RE = /arm|hand|finger|wrist|elbow|shoulder|glove/i;
const LEG_NAME_RE = /leg|foot|shoe|thigh|calf|hip|sock|boot|heel|ankle/i;
const ARTIFACT_RE = /sticker|decal|makeup|facepaint|lineart|debug|helper|ghost/i;

function meshKind(mesh) {
  const n = String(mesh.name || '').toLowerCase();
  if (ARTIFACT_RE.test(n)) return 'artifact';
  if (HAIR_NAME_RE.test(n)) return 'hair';
  if (HEAD_NAME_RE.test(n)) return 'head';
  if (LEG_NAME_RE.test(n)) return 'legs';
  if (ARM_NAME_RE.test(n)) return 'arms';
  if (BODY_NAME_RE.test(n)) return 'body';
  return 'other';
}

/** Stand-in tracker for manual mode: never sees a face, never moves the camera. */
const NO_TRACKER = Object.freeze({
  videoExpressionLane: -1,
  cropCanvas: null,
  trackingWidth: 0,
  trackingHeight: 0,
  subscribe: () => () => {},
  hasFace: () => false,
  getLatestEstimate: () => null,
  syncLaneCamera: () => false,
});

let startChain = Promise.resolve();
function startMindAR(mindar, stream) {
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
  const next = startChain.then(run, run);
  startChain = next.catch(() => {});
  return next;
}

export class PodcastLane {
  constructor({ index, viewEl, settings, onStatus }) {
    this.index = index;
    this.viewEl = viewEl;
    this.settings = settings;
    this.onStatus = onStatus || (() => {});

    this.audioLip = new AudioLipSync();
    this.running = false;
    this.modelLoaded = false;
    this.modelMissing = false;
    this.loadedModelId = '';

    this.mindar = null;
    this.renderer = null;
    this.scene = null;
    this.camera = null;
    this.faceAnchor = null;
    this.modelPivot = null;
    this.avatar = null;

    this.cropCanvas = null;
    this.sourceVideo = null;
    this.rect = null;
    /** Panel display crop (split region); tracking uses shared hub full frame. */
    this.displayRect = null;
    this.hub = null;
    /** Manual overlay mode (no face tracking). */
    this.manual = false;
    /** Follows panel camera in world space (must be in {@link scene}, not a child of camera). */
    this.overlayRig = null;
    this._pump = null;
    this._loadToken = 0;
    this._endResolve = null;
    this._exprCache = null;
    this._exprCacheKey = '';
    this._initialFitDone = false;
    this._mirrorFlip = false;
    this._resizeObs = null;
    this.bgPreview = null;
    /** MindAR is driving the anchor matrix (face found + followFace). */
    this._trackingFace = false;
    this._viewportFitTick = 0;
    this._manualMatrix = new THREE.Matrix4();
    /** True once MindAR has driven the anchor; then a lost face holds the last pose instead of snapping to centre. */
    this._everTracked = false;
    /** Per-character tracking direction rig (non-hub path). */
    this.trackRig = null;
    this._rigReady = false;
    this._rigPos = new THREE.Vector3();
    this._rigQuat = new THREE.Quaternion();
    this._rigScale = new THREE.Vector3(1, 1, 1);
    this._viewPos = new THREE.Vector3();
    this._unitScaleVec = new THREE.Vector3(1, 1, 1);
    this._trackedMatrix = new THREE.Matrix4();
    /** True while the model is shown as a centred overlay instead of on the tracked face. */
    this._overlayFallback = false;
    this._wasOffView = false;
    this._fallbackFit = 1;
    this._offViewFrames = 0;
    this._rigEuler = new THREE.Euler(0, 0, 0, 'YXZ');
    this.placementDrag = null;
    this._onPlacementDragChange = null;
    this._headFollowQuat = new THREE.Quaternion();
    /**
     * normal = follow video face when routed to this panel;
     * silent = no expressions;
     * dialogue = this character’s line is playing (audio lip-sync).
     */
    this.expressionDrive = 'normal';
    /** Per-panel MindAR: refresh crop canvas each animation frame (face-follow path). */
    this._feedCropCanvas = false;
  }

  setExpressionDrive(mode) {
    const allowed = new Set(['normal', 'silent', 'dialogue']);
    this.expressionDrive = allowed.has(mode) ? mode : 'normal';
  }

  /** Whether this lane may apply video blendshapes from the shared tracker. */
  _shouldApplyVideoExpressions() {
    if (this.expressionDrive === 'silent' || this.expressionDrive === 'dialogue') return false;
    if (this.hub) {
      const owner = this.hub.videoExpressionLane;
      if (owner < 0) return false;
      return owner === this.index;
    }
    return true;
  }

  _ensureTransparentRenderer() {
    if (!this.renderer) return;
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.toneMapping = THREE.NoToneMapping;
    if ('toneMappingExposure' in this.renderer) this.renderer.toneMappingExposure = 1;
    this.renderer.domElement.style.background = 'transparent';
    if (this.scene) this.scene.background = null;
  }

  /** Crop the full-frame tracker camera so this panel matches its video region. */
  _applyCropViewOffset() {
    const cam = this.camera;
    const rect = this.displayRect ?? this.rect;
    const el = this.renderer?.domElement;
    if (!cam || !rect || !el) return;
    const viewW = Math.max(1, el.clientWidth || el.width);
    const viewH = Math.max(1, el.clientHeight || el.height);
  const hubCanvas = this.hub?.cropCanvas;
  const rx = Number(rect.x) || 0;
  const ry = Number(rect.y) || 0;
  const rw = Math.max(0.02, Number(rect.w) || 1);
  const rh = Math.max(0.02, Number(rect.h) || 1);
  let fullW = this.hub?.trackingWidth || 0;
  let fullH = this.hub?.trackingHeight || 0;
  if (!fullW || !fullH) {
    fullW = hubCanvas?.width || viewW / rw;
    fullH = hubCanvas?.height || viewH / rh;
  }
  const offsetX = rx * fullW;
  const offsetY = ry * fullH;
    cam.setViewOffset(fullW, fullH, offsetX, offsetY, viewW, viewH);
  }

  _clearCropViewOffset() {
    if (this.camera?.view) this.camera.clearViewOffset();
  }

  /** Drive this panel from the shared tracker: camera + face anchor, like face-follow. */
  _syncHubFaceFollow() {
    if (!this.hub || !this.camera || !this.overlayRig) return false;
    const tracked = this.hub.syncLaneCamera(this.camera, this.overlayRig);
    this._applyCropViewOffset();
    return tracked;
  }

  /** Copy panel camera pose onto overlay rig so children are drawn by {@link THREE.WebGLRenderer#render}. */
  _syncOverlayRig() {
    if (!this.hub || !this.overlayRig || !this.camera) return;
    this.overlayRig.visible = true;
    this.overlayRig.matrixAutoUpdate = false;
    this.camera.updateMatrixWorld(true, false);
    this.overlayRig.matrix.copy(this.camera.matrixWorld);
    this.overlayRig.updateMatrixWorld(true);
  }

  /** Stable camera for hub overlay: model sits in front of a fixed view (not copied from MindAR). */
  _resetOverlayCamera() {
    if (!this.camera) return;
    this.camera.matrixAutoUpdate = true;
    this.camera.position.set(0, 0, 0);
    this.camera.rotation.set(0, 0, 0);
    this.camera.fov = 42;
    this.camera.near = 0.01;
    this.camera.far = 80;
    this.camera.updateProjectionMatrix();
    this.camera.updateMatrixWorld(true);
  }

  setPlacementDragHandler(fn) {
    this._onPlacementDragChange = typeof fn === 'function' ? fn : null;
  }

  _attachPlacementDrag() {
    if (!this.viewEl) return;
    if (!this.placementDrag) {
      this.placementDrag = new PodcastLanePlacementDrag(this, {
        onChange: (p) => this._onPlacementDragChange?.(p),
      });
    }
    this.placementDrag.enabled = this.modelLoaded;
    if (this.modelLoaded) this.placementDrag.attach(this.viewEl);
    else this.placementDrag.detach();
  }

  keepModelVisible() {
    if (!this.modelLoaded) return;
    if (this.overlayRig) this.overlayRig.visible = true;
    if (this.faceAnchor?.group) this.faceAnchor.group.visible = true;
    if (this.modelPivot) {
      this.modelPivot.visible = true;
      this.modelPivot.matrixAutoUpdate = true;
      this.modelPivot.scale.set(1, 1, 1);
    }
    const root = this._modelRoot();
    if (!root) return;
    root.visible = true;
    root.traverse((o) => {
      if (!o.isMesh) return;
      o.frustumCulled = false;
    });
    this._applyBodyParts();
  }

  async _waitForContainerSize(el, maxMs = 3000) {
    const deadline = performance.now() + maxMs;
    while (performance.now() < deadline) {
      if (el.clientWidth >= 24 && el.clientHeight >= 24) return true;
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    return el.clientWidth >= 8;
  }

  fitLaneViewport() {
    if (!this.renderer) return;
    const mirror = this._mirrorFlip;
    const fill =
      'position:absolute;inset:0;width:100%;height:100%;object-fit:cover;object-position:center center;display:block;';
    const gl = this.renderer.domElement;
    const pe = this.modelLoaded ? 'auto' : 'none';
    const cursor = this.modelLoaded ? 'grab' : 'default';
    gl.style.cssText = `${fill}z-index:3;pointer-events:${pe};cursor:${cursor};background:transparent;opacity:1;`;
    if (this.hub) {
      if (this.bgPreview) this.bgPreview.style.cssText = fill + 'z-index:0;';
      return;
    }
    const { mindar } = this;
    if (!mindar?.video) return;
    mindar.video.style.cssText = `${fill}z-index:1;border:none;transform:${mirror ? 'scaleX(-1)' : 'none'};`;
    const cssCanvas = mindar.cssRenderer?.domElement;
    if (cssCanvas) cssCanvas.style.display = 'none';
    if (this.bgPreview) this.bgPreview.style.cssText = fill + 'z-index:0;';
  }

  _observeViewport() {
    this._resizeObs?.disconnect();
    this._resizeObs = new ResizeObserver(() => this.fitLaneViewport());
    this._resizeObs.observe(this.viewEl);
  }

  /** Face-follow wanted and a tracker is actually driving this lane (never in manual mode). */
  _follow() {
    return !this.manual && !!this.settings.followFace;
  }

  /**
   * @param {boolean} [manual] No face tracking at all: the model is a plain overlay you place by hand
   *   (drag / sliders). Needs no camera or MindAR, so it always shows.
   */
  async start({ sourceVideo, displayRect, rect, mirror = false, hub = null, manual = false }) {
    if (this.running) await this.stop();
    if (!sourceVideo?.videoWidth) throw new Error('Upload a video first');

    this.sourceVideo = sourceVideo;
    this.displayRect = displayRect ?? rect;
    this.rect = this.displayRect;
    this.manual = !!manual;
    this.hub = this.manual ? NO_TRACKER : hub || null;
    this._mirrorFlip = !!mirror;

    await this._waitForContainerSize(this.viewEl);

    if (this.hub) {
      await this._startSharedHub();
      return;
    }

    const { width, height } = trackingCropPixelSize(
      this.displayRect,
      sourceVideo.videoWidth,
      sourceVideo.videoHeight
    );
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    this.cropCanvas = canvas;
    this._drawFrame();

    /** No fixed fps: a new frame is pushed whenever the crop canvas is redrawn (0 would need requestFrame()). */
    const stream = canvas.captureStream();
    if (!stream.getVideoTracks().length) {
      this._clearPump();
      throw new Error('This browser cannot capture the cropped video');
    }

    this.viewEl.innerHTML = '';
    const mindar = new MindARThree({
      container: this.viewEl,
      uiLoading: 'no',
      uiScanning: 'no',
      uiError: 'no',
      disableFaceMirror: !mirror,
    });
    this.mindar = mindar;
    ({ renderer: this.renderer, scene: this.scene, camera: this.camera } = mindar);
    this.renderer.domElement.classList.add('lane-gl');
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.toneMapping = THREE.NoToneMapping;
    this.scene.background = null;
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0xbbbbff, 1.35));
    const key = new THREE.DirectionalLight(0xffffff, 0.95);
    key.position.set(0.2, 0.45, 1.5);
    this.scene.add(key);

    this.faceAnchor = mindar.addAnchor(1);
    this.modelPivot = new THREE.Group();
    // MindAR drives faceAnchor; trackRig copies its pose with the per-character direction / gain / smoothing settings.
    this.trackRig = new THREE.Group();
    this.trackRig.name = 'podcastTrackRig';
    this.trackRig.matrixAutoUpdate = false;
    this.scene.add(this.trackRig);
    this.trackRig.add(this.modelPivot);
    this.faceAnchor.group.visible = true;
    this._rigReady = false;

    this.bgPreview = document.createElement('canvas');
    this.bgPreview.className = 'lane-bg-preview';
    this.viewEl.insertBefore(this.bgPreview, this.viewEl.firstChild);

    try {
      await startMindAR(mindar, stream);
    } catch (err) {
      await this.stop();
      throw new Error(err?.message || 'Could not start face tracking');
    }

    this.mindar.video?.play?.().catch(() => {});
    this._feedCropCanvas = true;
    this._everTracked = false;
    this.fitLaneViewport();
    this._observeViewport();
    this.running = true;
    this._initialFitDone = false;
    this._trackingFace = false;
    this._attachPlacementDrag();
    this.renderer.setAnimationLoop(() => this._onLoop());
  }

  async _startSharedHub() {
    this.viewEl.innerHTML = '';
    this.bgPreview = document.createElement('canvas');
    this.bgPreview.className = 'lane-bg-preview';
    this.viewEl.appendChild(this.bgPreview);

    const w = Math.max(1, this.viewEl.clientWidth);
    const h = Math.max(1, this.viewEl.clientHeight);
    const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true, premultipliedAlpha: false });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(w, h, false);
    renderer.setClearColor(0x000000, 0);
    renderer.toneMapping = THREE.NoToneMapping;
    this.renderer = renderer;
    renderer.domElement.classList.add('lane-gl');
    this.viewEl.appendChild(renderer.domElement);
    this._ensureTransparentRenderer();

    this.scene = new THREE.Scene();
    this.scene.background = null;
    this.camera = new THREE.PerspectiveCamera(42, w / h, 0.01, 80);
    this._resetOverlayCamera();
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0xccccff, 2));
    const key = new THREE.DirectionalLight(0xffffff, 1.25);
    key.position.set(0.25, 0.55, 1.2);
    this.scene.add(key);
    const fill = new THREE.DirectionalLight(0xffffff, 0.55);
    fill.position.set(-0.4, -0.2, 0.8);
    this.scene.add(fill);

    this.overlayRig = new THREE.Group();
    this.overlayRig.name = 'podcastOverlayRig';
    this.scene.add(this.overlayRig);
    this.modelPivot = new THREE.Group();
    this.modelPivot.name = 'podcastModelPivot';
    this.overlayRig.add(this.modelPivot);
    this.faceAnchor = { group: this.modelPivot };

    this.mindar = null;
    this._drawFrame();
    this._pump = setInterval(() => this._drawFrame(), 33);

    this.fitLaneViewport();
    this._observeViewport();
    this.running = true;
    this._initialFitDone = false;
    this._trackingFace = false;
    this._attachPlacementDrag();
    this._hubUnsub = this.hub.subscribe(() => {
      if (this.running && this._follow()) this._syncHubFaceFollow();
    });
    this.renderer.setAnimationLoop(() => this._onLoop());
  }

  _resizeRenderer() {
    if (!this.renderer || !this.viewEl) return;
    const w = Math.max(1, this.viewEl.clientWidth);
    const h = Math.max(1, this.viewEl.clientHeight);
    this.renderer.setSize(w, h, false);
    const followHub = !!(this.hub && this._follow());
    if (this.camera && !followHub) {
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
    }
  }

  async waitForFaceDetected(timeoutMs = 12000) {
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
      if (this._hasFaceEstimate()) return true;
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    return false;
  }

  autoFitModel({ resetPlacement = false } = {}) {
    const root = this._modelRoot();
    if (!root) return;
    attachModelLikeBlender(root, { blenderScale: 2, vrm: this.avatar?.vrm });
    if (resetPlacement) {
      Object.assign(
        this.settings.placement,
        this.hub ? { ...PODCAST_VISIBLE_PLACEMENT } : { ...DEFAULT_PLACEMENT }
      );
    }
    if (this.hub) this._fitModelToOverlayView();
    this.applySettings();
  }

  /** Re-center model in the panel (hub overlay). */
  ensureVisibleOnScreen({ resetPlacement = false } = {}) {
    if (resetPlacement) {
      Object.assign(this.settings.placement, { ...PODCAST_VISIBLE_PLACEMENT });
    }
    if (this.hub) {
      this._syncOverlayRig();
      this._fitModelToOverlayView();
    }
    this.applySettings();
    this.keepModelVisible();
    if (this.renderer && this.scene && this.camera) {
      this.renderer.render(this.scene, this.camera);
    }
  }

  drawCropFrame() {
    this._drawFrame();
  }

  _drawFrame() {
    const v = this.sourceVideo;
    const rect = this.displayRect ?? this.rect;
    if (!v || !rect || !v.videoWidth || v.readyState < 2) return;

    const c = this.cropCanvas;
    if (c) {
      const { sx, sy, sw, sh } = cropSourceRect(rect, v.videoWidth, v.videoHeight);
      const ctx = c.getContext('2d');
      ctx.imageSmoothingEnabled = !this._feedCropCanvas;
      if (!this._feedCropCanvas) ctx.imageSmoothingQuality = 'high';
      if (this._mirrorFlip) {
        ctx.save();
        ctx.translate(c.width, 0);
        ctx.scale(-1, 1);
        ctx.drawImage(v, sx, sy, sw, sh, 0, 0, c.width, c.height);
        ctx.restore();
      } else {
        ctx.drawImage(v, sx, sy, sw, sh, 0, 0, c.width, c.height);
      }
    }
    this._paintBgPreview();
  }

  _paintBgPreview() {
    if (!this.bgPreview || !this.viewEl) return;
    const v = this.sourceVideo;
    const rect = this.displayRect ?? this.rect;
    if (!v?.videoWidth || !rect) return;
    const w = Math.max(1, this.viewEl.clientWidth);
    const h = Math.max(1, this.viewEl.clientHeight);
    if (this.bgPreview.width !== w || this.bgPreview.height !== h) {
      this.bgPreview.width = w;
      this.bgPreview.height = h;
    }
    const ctx = this.bgPreview.getContext('2d');
    if (!ctx) return;
    const { sx, sy, sw, sh } = cropSourceRect(rect, v.videoWidth, v.videoHeight);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    if (this._mirrorFlip) {
      ctx.save();
      ctx.translate(w, 0);
      ctx.scale(-1, 1);
      ctx.drawImage(v, sx, sy, sw, sh, 0, 0, w, h);
      ctx.restore();
    } else {
      ctx.drawImage(v, sx, sy, sw, sh, 0, 0, w, h);
    }
  }

  _clearPump() {
    if (this._pump) clearInterval(this._pump);
    this._pump = null;
  }

  async stop() {
    this.placementDrag?.detach();
    this._loadToken += 1;
    this.stopAudio();
    this._clearPump();
    this._resizeObs?.disconnect();
    this._resizeObs = null;
    try {
      this.renderer?.setAnimationLoop?.(null);
    } catch {
      /* ignore */
    }
    const mindar = this.mindar;
    if (mindar) {
      try {
        mindar.stop();
      } catch (err) {
        console.warn(err);
        mindar.video?.remove();
      }
    }
    try {
      this.renderer?.dispose();
    } catch {
      /* ignore */
    }
    this._hubUnsub?.();
    this._hubUnsub = null;
    this._feedCropCanvas = false;
    this.viewEl.innerHTML = '';
    this.mindar = null;
    this.hub = null;
    this.renderer = null;
    this.scene = null;
    this.camera = null;
    this.faceAnchor = null;
    this.overlayRig = null;
    this.trackRig = null;
    this._rigReady = false;
    this._overlayFallback = false;
    this._wasOffView = false;
    this.modelPivot = null;
    this.avatar = null;
    this.cropCanvas = null;
    this.bgPreview = null;
    this.running = false;
    this.modelLoaded = false;
    this.loadedModelId = '';
    this._initialFitDone = false;
    this._trackingFace = false;
  }

  dispose() {
    this.stop();
    this.audioLip.dispose();
  }

  async loadModel({ initialAutoFit = true, resetPlacement = false } = {}) {
    if (!this.running || !this.modelPivot) throw new Error('Start tracking first');
    const token = ++this._loadToken;
    const wantedId = this.settings.modelId;
    const source = await getModelSource(wantedId);
    this.modelMissing = !!wantedId && source.id !== wantedId;

    const avatar = new FaceAvatar();
    let sceneRoot;
    try {
      sceneRoot = await avatar.init(source);
    } catch (err) {
      throw new Error(err?.message || `Could not load “${source.name || wantedId}”`);
    }
    if (token !== this._loadToken || !this.modelPivot) return null;
    if (!sceneRoot) throw new Error(`Model “${source.name || wantedId}” is empty or invalid`);

    this.modelPivot.clear();
    this.avatar = avatar;
    this.modelPivot.add(sceneRoot);
    this.modelLoaded = true;
    this.loadedModelId = source.id;
    this.settings.modelId = source.id;
    this.settings.modelName = source.name;

    if (resetPlacement) {
      Object.assign(
        this.settings.placement,
        this.hub ? { ...PODCAST_VISIBLE_PLACEMENT } : { ...PODCAST_DEFAULT_PLACEMENT }
      );
    }
    this._initialFitDone = true;
    attachModelLikeBlender(sceneRoot, { blenderScale: 2, vrm: avatar.vrm });
    this._measureFallbackFit();
    if (this.hub && resetPlacement) this._fitModelToOverlayView();
    this._trackingFace = false;
    if (this.hub) this._syncOverlayRig();
    this.applySettings();
    if (!this.hub) this._pinManualAnchor();
    this.keepModelVisible();
    this.fitLaneViewport();
    this._attachPlacementDrag();
    this.renderer.render(this.scene, this.camera);
    return source;
  }

  syncModelParent() {
    this._trackingFace = !!(this.settings.followFace && this._hasFaceEstimate() && !this.hub);
    this.applySettings();
    if (!this._trackingFace) this._pinManualAnchor();
  }

  _modelRoot() {
    return this.avatar?.displayRoot ?? this.avatar?.gltf?.scene ?? null;
  }

  /**
   * Keep the face anchor in front of the AR camera so the model is visible and
   * placement sliders use the same full numbers as face-follow (posY -13, etc.).
   */
  _fitModelToOverlayView() {
    if (!this.hub) return;
    const root = this._modelRoot();
    if (!root) return;
    this.modelPivot.updateWorldMatrix(true, true);
    const box = new THREE.Box3().setFromObject(root);
    if (box.isEmpty()) return;
    const size = box.getSize(new THREE.Vector3());
    const maxDim = Math.max(size.x, size.y, size.z, 1e-6);
    if (maxDim < HUB_TARGET_HEAD_SIZE * 0.2 || maxDim > HUB_TARGET_HEAD_SIZE * 2.5) {
      const mul = HUB_TARGET_HEAD_SIZE / maxDim;
      root.scale.multiplyScalar(mul);
      const p = this.settings.placement;
      p.scaleMul = Math.min(10, Math.max(0.12, (Number(p.scaleMul) || 1) * mul));
    }
  }

  /** Re-evaluate the model's parent pose (tracked face or centred overlay). Kept for older call sites. */
  _pinManualAnchor() {
    if (this.hub) return;
    this._updateTrackRig();
  }

  /**
   * Overlay pose: the model sits centred in front of the lane camera, in metres like the manual hub overlay.
   * MindAR's camera is in cm-like units (near plane = 1), so the rig is scaled by {@link FALLBACK_UNIT_SCALE};
   * otherwise a model 0.5 units away would be clipped by the near plane and never show.
   */
  _overlayRigMatrix() {
    const cam = this.camera;
    if (!cam) return this._manualMatrix;
    cam.updateWorldMatrix(true, false);
    this._manualMatrix.copy(cam.matrixWorld);
    this._manualMatrix.scale(this._unitScaleVec.setScalar(FALLBACK_UNIT_SCALE));
    return this._manualMatrix;
  }

  /** True when the placement numbers are in overlay units (manual hub overlay or centred fallback). */
  isOverlayPose() {
    return !!this.hub || this._overlayFallback;
  }

  /** World units per metre of overlay placement (the fallback rig is scaled for MindAR's cm-like camera). */
  overlayWorldPerMetre() {
    return this.hub ? 1 : FALLBACK_UNIT_SCALE;
  }

  /** Scale that makes the whole model fill most of the panel in overlay mode (measured once per model load). */
  _measureFallbackFit() {
    const root = this._modelRoot();
    const cam = this.camera;
    this._fallbackFit = 1;
    if (!root || !cam || this.hub) return;
    root.updateWorldMatrix(true, true);
    const box = new THREE.Box3().setFromObject(root);
    if (box.isEmpty()) return;
    const size = box.getSize(new THREE.Vector3());
    const maxDim = Math.max(size.x, size.y, size.z, 1e-6);
    // Rig (if any) is scaled when measuring; convert back to metres.
    const rigScale = this.trackRig ? new THREE.Vector3().setFromMatrixScale(this.trackRig.matrixWorld).x || 1 : 1;
    const modelMax = maxDim / rigScale;
    const halfFov = (cam.fov * Math.PI) / 360;
    const viewH = 2 * HUB_OVERLAY_DEPTH * Math.tan(halfFov);
    const viewW = viewH * (cam.aspect || 1);
    const target = 0.87 * Math.min(viewH, viewW);
    this._fallbackFit = Math.min(50, Math.max(0.001, target / modelMax));
  }

  /** True when the tracked pose (camera space) projects inside (a margin around) this panel, in front of the camera. */
  _trackedPoseInView(pos) {
    const cam = this.camera;
    if (!cam) return true;
    cam.updateWorldMatrix(true, false);
    this._viewPos.copy(pos).applyMatrix4(cam.matrixWorld).project(cam);
    const { x, y, z } = this._viewPos;
    return Number.isFinite(x + y + z) && z > -1 && z < 1 && Math.abs(x) <= 1.4 && Math.abs(y) <= 1.4;
  }

  /**
   * Parent pose for the model ({@link trackRig}), once per frame.
   * - Tracked: MindAR's face anchor with this character's direction / gain / smoothing settings.
   * - Overlay: centred in front of the camera (no face yet, Follow face off, or the tracked pose is off-panel),
   *   so the model is never lost. A lost face after tracking started holds the last pose.
   */
  _updateTrackRig() {
    const rig = this.trackRig;
    const g = this.faceAnchor?.group;
    if (!rig || !g) return;
    rig.visible = true;
    const t = this.settings.tracking;
    const wantTracked = !!(this._follow() && this._everTracked && t);

    let trackedOk = false;
    if (wantTracked) {
      g.matrix.decompose(this._rigPos, this._rigQuat, this._rigScale);
      const move = Number(t.moveGain);
      const rot = Number(t.rotGain);
      const mg = Number.isFinite(move) ? move : 1;
      const rg = Number.isFinite(rot) ? rot : 1;
      const pos = this._rigPos;
      pos.x *= (t.invertX ? -1 : 1) * mg;
      pos.y *= (t.invertY ? -1 : 1) * mg;

      const e = this._rigEuler.setFromQuaternion(this._rigQuat, 'YXZ');
      e.x *= (t.invertPitch ? -1 : 1) * rg;
      e.y *= (t.invertYaw ? -1 : 1) * rg;
      e.z *= (t.invertRoll ? -1 : 1) * rg;
      this._rigQuat.setFromEuler(e);

      const s = Math.min(0.95, Math.max(0, Number(t.smoothing) || 0));
      this._prevRigPos = this._prevRigPos || new THREE.Vector3();
      this._prevRigQuat = this._prevRigQuat || new THREE.Quaternion();
      if (s > 0 && this._rigReady) {
        // Blend the new target toward the previous output (s = weight of the previous frame).
        pos.lerp(this._prevRigPos, s);
        this._rigQuat.slerp(this._prevRigQuat, s);
      }
      this._prevRigPos.copy(pos);
      this._prevRigQuat.copy(this._rigQuat);
      this._rigReady = true;
      this._trackedMatrix.compose(pos, this._rigQuat, this._rigScale);

      // Safety net: a tracked pose that lands outside the panel (bad detection, wrong crop) must not hide the model.
      if (this._trackedPoseInView(pos)) {
        this._offViewFrames = 0;
        trackedOk = true;
      } else {
        this._offViewFrames += 1;
        trackedOk = this._offViewFrames < OFF_VIEW_FRAMES;
      }
    } else {
      this._rigReady = false;
      this._offViewFrames = 0;
    }

    if (wantTracked && !trackedOk && this._offViewFrames === OFF_VIEW_FRAMES) {
      console.warn(`[podcast-split] lane ${this.index + 1}: tracked face is outside the panel; showing the model centred`);
      this.onStatus('Tracked face is outside this panel — showing model centred (check the crop)');
    }
    if (wantTracked && trackedOk && this._overlayFallback && this._offViewFrames === 0 && this._wasOffView) {
      this.onStatus(`Following · ${this.settings.modelName || 'model'}`);
    }
    this._wasOffView = wantTracked && !trackedOk;

    const overlay = !(wantTracked && trackedOk);
    if (overlay !== this._overlayFallback) {
      this._overlayFallback = overlay;
      this._applyPlacement();
    }
    if (overlay) rig.matrix.copy(this._overlayRigMatrix());
    else rig.matrix.copy(this._trackedMatrix);
    rig.matrixWorldNeedsUpdate = true;
    rig.updateMatrixWorld(true);
  }

  applySettings() {
    this._applyPlacement();
    this._applyBodyParts();
    this._exprCacheKey = '';
    if (this.audioLip.hasAudio()) {
      this.audioLip.setIntensity(laneSensitivities(this.settings.face).audioLipSyncMultiplier);
    }
    if (this.modelLoaded && !this._trackingFace) this._pinManualAnchor();
  }

  /** Same as face-follow.html model pivot placement (full range). */
  _applyPlacement() {
    if (!this.modelPivot) return;
    const p = this.settings.placement;
    const deg = Math.PI / 180;
    const followHub = !!(this.hub && this._follow() && this.hub.hasFace());
    // Overlay = manual hub overlay, or a MindAR lane with no usable tracked pose (centred in front of the camera).
    const overlay = (this.hub && !followHub) || (!this.hub && this._overlayFallback);
    if (overlay) {
      const u = HUB_PLACEMENT_UNIT;
      this.modelPivot.position.set(
        (Number(p.posX) || 0) * u * 2.8,
        (Number(p.posY) || 0) * u,
        -(HUB_OVERLAY_DEPTH - (Number(p.posZ) || 0) * u * 8)
      );
      this.modelPivot.rotation.set(p.rotX * deg, p.rotY * deg, p.rotZ * deg);
    } else {
      this.modelPivot.position.set(p.posX, p.posY, p.posZ);
      this.modelPivot.rotation.set(p.rotX * deg, p.rotY * deg, p.rotZ * deg);
    }
    this.modelPivot.scale.set(1, 1, 1);
    const root = this._modelRoot();
    if (root) {
      const fit = !this.hub && this._overlayFallback ? this._fallbackFit : 1;
      root.scale.setScalar(2 * (p.scaleMul || 1) * fit);
    }
  }

  _applyBodyParts() {
    const root = this.avatar?.displayRoot ?? this.avatar?.vrm?.scene ?? this.avatar?.gltf?.scene;
    if (!root) return;
    const parts = this.settings.bodyParts;
    const headOnly = !!parts.headOnly;
    const showHead = headOnly ? true : parts.showHead !== false;
    const showHair = headOnly ? true : parts.showHair !== false;
    root.traverse((obj) => {
      if (!obj.isMesh) return;
      let visible = true;
      switch (meshKind(obj)) {
        case 'artifact':
          visible = false;
          break;
        case 'head':
          visible = showHead;
          break;
        case 'hair':
          visible = showHair;
          break;
        case 'body':
          visible = headOnly ? false : parts.showBody !== false;
          break;
        case 'arms':
          visible = headOnly ? false : parts.showArms !== false;
          break;
        case 'legs':
          visible = headOnly ? false : parts.showLegs !== false;
          break;
        default:
          visible = headOnly ? false : parts.showBody !== false || showHead;
          break;
      }
      if (headOnly && /face|hair|eye|mouth|iris|highlight/i.test(String(obj.name || ''))) {
        visible = true;
      }
      obj.visible = visible;
    });
  }

  _expressionOptions() {
    const face = this.settings.face;
    const app = laneSensitivities(face);
    const audioPlaying = this.audioLip.isPlaying();
    const key = [
      face.override,
      audioPlaying,
      app.faceIntensity,
      app.eyesIntensity,
      app.mouthIntensity,
      app.audioLipSyncMultiplier,
      app.expressionsEnabled,
      app.eyesEnabled,
      app.mouthEnabled,
      app.audioLipSyncEnabled,
      face.smoothing,
    ].join('|');
    if (this._exprCache && key === this._exprCacheKey) return this._exprCache;

    const useAudioMouth = app.audioLipSyncEnabled;
    const enabled =
      app.expressionsEnabled || app.mouthEnabled || app.eyesEnabled || useAudioMouth;
    this._exprCacheKey = key;
    this._exprCache = {
      enabled,
      intensity: app.faceIntensity,
      mouthIntensity: audioPlaying ? app.audioLipSyncMultiplier : app.mouthIntensity,
      exprSettings: buildExprSettingsFromApp(app),
      useAudioMouth,
      audioLip: this.audioLip,
      trackingLerp: laneTrackingLerp(face),
    };
    return this._exprCache;
  }

  _hasFaceEstimate() {
    if (this.hub) return this.hub.hasFace();
    const est = this.mindar?.getLatestEstimate?.();
    return !!est?.blendshapes?.categories?.length;
  }

  _latestEstimate() {
    if (this.hub) return this.hub.getLatestEstimate();
    return this.mindar?.getLatestEstimate?.() ?? null;
  }

  _onLoop() {
    if (!this.renderer || !this.scene || !this.camera) return;

    if (this._feedCropCanvas && this.cropCanvas) this._drawFrame();

    this._viewportFitTick += 1;
    if (this._viewportFitTick % 4 === 0) {
      this.fitLaneViewport();
      if (this.hub) this._resizeRenderer();
    }

    const hasFace = this._hasFaceEstimate();
    const followHub = !!(this.hub && this._follow());
    const useMindarAnchor = followHub || (!this.hub && !!(this.settings.followFace && hasFace));
    this._trackingFace = useMindarAnchor;
    if (useMindarAnchor && !this.hub) this._everTracked = true;

    if (this.hub) {
      if (this._follow()) {
        this._syncHubFaceFollow();
      } else {
        this._clearCropViewOffset();
        this._resetOverlayCamera();
        this._syncOverlayRig();
      }
    }

    this.keepModelVisible();

    if (this.hub) {
      if (this.modelLoaded) this._applyPlacement();
    } else {
      const g = this.faceAnchor?.group;
      if (g) {
        g.visible = true;
        g.matrixAutoUpdate = false;
      }
      this._updateTrackRig();
    }

    const estimate = this._latestEstimate();
    const avatar = this.avatar;
    if (avatar) {
      const opts = this._expressionOptions();
      avatar.setExpressionOptions(opts);
      const audioDriving =
        this.expressionDrive !== 'silent' &&
        opts.useAudioMouth &&
        this.audioLip.enabled &&
        this.audioLip.isPlaying();
      const videoDriving = this._shouldApplyVideoExpressions();

      if (audioDriving) {
        avatar.updateAudioLipSync();
        if (videoDriving && estimate?.blendshapes && opts.enabled) {
          avatar.updateFaceExpressionsLive(estimate.blendshapes);
        }
      } else if (videoDriving && estimate?.blendshapes && opts.enabled) {
        avatar.updateBlendshapes(estimate.blendshapes);
      } else {
        avatar.fadeExpressions();
      }
      avatar.updateVrm(0.016);
    }
    this.renderer.render(this.scene, this.camera);
  }

  async playBlob(blob) {
    this.stopAudio();
    this.audioLip.setIntensity(laneSensitivities(this.settings.face).audioLipSyncMultiplier);
    await this.audioLip.loadFile(blob);
    return new Promise((resolve, reject) => {
      this._endResolve = resolve;
      this.audioLip.onEnded(() => this._finishAudio());
      this.audioLip.play(true).catch((err) => {
        this._finishAudio();
        reject(err);
      });
    });
  }

  _finishAudio() {
    const done = this._endResolve;
    this._endResolve = null;
    if (done) done();
  }

  pauseAudio() {
    this.audioLip.pause();
  }

  async resumeAudio() {
    await this.audioLip.resume();
  }

  stopAudio() {
    this.audioLip.stop();
    this._finishAudio();
  }

  isSpeaking() {
    return this.audioLip.isPlaying();
  }
}