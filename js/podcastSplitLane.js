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
/** Head height in face widths (the face anchor's unit): a head is ~1.5x as tall as the face is wide. */
const TRACK_HEAD_LOCAL = 1.5;
/** Nose-tip anchor -> head centre, in face widths (head centre sits above and behind the nose tip). */
const TRACK_HEAD_OFFSET_Y = 0.2;
const TRACK_HEAD_OFFSET_Z = -0.5;
/** Frames the tracked anchor may sit outside the panel before the model falls back to a centred pose. */
const OFF_VIEW_FRAMES = 45;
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
    /** On-screen face position in overlay metres, added to the placement sliders while following. */
    this._faceNudge = new THREE.Vector3();
    this._faceNudgeActive = false;
    /** True while the rig is the face anchor (left/right, depth and turn), not the centred overlay. */
    this._onFace = false;
    this._faceQuatOk = false;
    this._faceDebug = {
      detected: false,
      ndcX: null,
      ndcY: null,
      following: false,
      modelX: null,
      modelY: null,
      modelZ: null,
    };
    this._suspendRigUpdate = false;
    this._sliderQuat = new THREE.Quaternion();
    /** True while the model is shown as a centred overlay instead of on the tracked face. */
    this._overlayFallback = false;
    this._wasOffView = false;
    this._fallbackFit = 1;
    /** Model root position right after attachModelLikeBlender (= -head centre). */
    this._rootBasePos = new THREE.Vector3();
    /** Root position that puts the head centre on the pivot at unit scale (base, nudged to the skull centre). */
    this._rootAnchorPos = new THREE.Vector3();
    this._trackedFit = 1;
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
    if (this.viewEl) this.viewEl.style.transform = this._mirrorFlip ? 'scaleX(-1)' : '';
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
    mindar.video.style.cssText = `${fill}z-index:1;border:none;`;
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
      disableFaceMirror: true,
    });
    this.mindar = mindar;
    ({ renderer: this.renderer, scene: this.scene, camera: this.camera } = mindar);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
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
    const renderer = new THREE.WebGLRenderer({
      alpha: true,
      antialias: true,
      premultipliedAlpha: false,
      preserveDrawingBuffer: true,
    });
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
    this._beginModelFit();
    attachModelLikeBlender(root, { blenderScale: 2, vrm: this.avatar?.vrm });
    this._captureRootBase();
    this._measureFallbackFit();
    this._endModelFit();
    if (resetPlacement) {
      Object.assign(
        this.settings.placement,
        this.hub ? { ...PODCAST_VISIBLE_PLACEMENT } : { ...DEFAULT_PLACEMENT }
      );
    }
    this.applySettings();
  }

  /** Re-center model in the panel (hub overlay). */
  ensureVisibleOnScreen({ resetPlacement = false } = {}) {
    if (resetPlacement) {
      Object.assign(this.settings.placement, { ...PODCAST_VISIBLE_PLACEMENT });
    }
    if (this.hub) this._syncOverlayRig();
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
      ctx.drawImage(v, sx, sy, sw, sh, 0, 0, c.width, c.height);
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
    ctx.drawImage(v, sx, sy, sw, sh, 0, 0, w, h);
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
      this.renderer?.forceContextLoss?.();
    } catch {
      /* ignore */
    }
    if (this.viewEl) this.viewEl.style.transform = '';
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
    this._beginModelFit();
    attachModelLikeBlender(sceneRoot, { blenderScale: 2, vrm: avatar.vrm });
    this._captureRootBase();
    this._measureFallbackFit();
    this._endModelFit();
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

  /**
   * Placement numbers are metres in the fixed overlay frame (the one Manual mode uses).
   * Tracked mode uses that same frame and only adds the face's on-screen position, so zoom and
   * left/right behave exactly as in Manual mode and the model can't fall out of the panel's units.
   */
  isOverlayPose() {
    if (!this.hub) return true;
    return !(this._follow() && this.hub.hasFace());
  }

  /** World units per placement unit (one face width) while the model rides a tracked face, plus axis signs. */
  trackedDragUnits() {
    const t = this.settings.tracking || {};
    const s = this._rigScale.x;
    return {
      perUnit: Number.isFinite(s) && s > 1e-6 ? s : 1,
      signX: t.invertX ? -1 : 1,
      signY: t.invertY ? -1 : 1,
    };
  }

  /** World units per metre of overlay placement (the fallback rig is scaled for MindAR's cm-like camera). */
  overlayWorldPerMetre() {
    return this.hub ? 1 : FALLBACK_UNIT_SCALE;
  }

  /**
   * Fit the model while the tracking rig is unscaled. The rig is ×100 during tracking (MindAR's camera is in
   * centimetres); fitting against that writes the head offset 100× too big, so the mesh sits far off screen
   * even though the sliders and the face readout look normal. Manual mode never scales the rig, which is
   * why the same model shows there.
   */
  _beginModelFit() {
    this._suspendRigUpdate = true;
    const rig = this.trackRig;
    if (!rig) return;
    rig.matrix.identity();
    rig.matrixWorldNeedsUpdate = true;
    rig.updateMatrixWorld(true);
  }

  _endModelFit() {
    this._suspendRigUpdate = false;
  }

  /** Remember where attachModelLikeBlender put the model root (= -head centre) before any re-scaling. */
  _captureRootBase() {
    const root = this._modelRoot();
    if (root) this._rootBasePos.copy(root.position);
    this._rootAnchorPos.copy(this._rootBasePos);
  }

  /**
   * Per-model calibration (once per load), so any model lands on a face / in a panel regardless of its units:
   * - tracked fit: head height = TRACK_HEAD_LOCAL face widths (the face anchor's unit is the face width).
   * - overlay fit: VRM head fills ~45% of the panel (body hangs below, podcast shot); other models fit whole.
   * Both keep the head centre on the pivot, so scale and position sliders never lose the model.
   */
  _measureFallbackFit() {
    const root = this._modelRoot();
    const cam = this.camera;
    this._fallbackFit = 1;
    this._trackedFit = 1;
    this._rootAnchorPos.copy(this._rootBasePos);
    if (!root || !cam) return;
    const pivot = this.modelPivot;
    if (pivot) {
      pivot.position.set(0, 0, 0);
      pivot.rotation.set(0, 0, 0);
    }
    root.updateWorldMatrix(true, true);
    const box = new THREE.Box3().setFromObject(root);
    if (box.isEmpty()) return;
    const pivotPos = new THREE.Vector3();
    if (pivot) pivotPos.setFromMatrixPosition(pivot.matrixWorld);
    // Rig (if any) is scaled when measuring; convert back to model units.
    const rigScale = this.trackRig ? new THREE.Vector3().setFromMatrixScale(this.trackRig.matrixWorld).x || 1 : 1;
    const size = box.getSize(new THREE.Vector3());
    const fullMax = Math.max(size.x, size.y, size.z, 1e-6) / rigScale;

    let headH = 0; // head height at root scale 2
    if (this.avatar?.vrm?.humanoid) {
      // Head bone sits at -rootBase.y above the pivot (root scale 2); head height ~ 1.15 x (top - head bone).
      const topAboveHead = (box.max.y - pivotPos.y) / rigScale + this._rootBasePos.y;
      if (topAboveHead > 1e-4) {
        headH = 1.15 * topAboveHead;
        // Aim at the skull centre, not the neck bone.
        this._rootAnchorPos.y -= 0.25 * topAboveHead;
      }
    } else {
      const headBox = new THREE.Box3();
      root.traverse((o) => {
        if (o.isMesh && meshKind(o) === 'head') headBox.union(new THREE.Box3().setFromObject(o));
      });
      if (!headBox.isEmpty()) headH = headBox.getSize(new THREE.Vector3()).y / rigScale;
    }

    this._trackedFit = Math.min(500, Math.max(0.0005, TRACK_HEAD_LOCAL / (headH || fullMax)));

    const halfFov = (cam.fov * Math.PI) / 360;
    const viewH = 2 * HUB_OVERLAY_DEPTH * Math.tan(halfFov);
    const viewW = viewH * (cam.aspect || 1);
    const headMode = this.avatar?.vrm?.humanoid && headH > 0;
    const ref = headMode ? headH : fullMax;
    const frac = headMode ? 0.45 : 0.87;
    this._fallbackFit = Math.min(500, Math.max(0.0005, (frac * Math.min(viewH, viewW)) / ref));
  }
  /** True when the tracked pose (camera space) projects inside (a margin around) this panel, in front of the camera. */
  _trackedPoseInView(pos) {
    const cam = this.camera;
    if (!cam) return true;
    cam.updateWorldMatrix(true, false);
    this._viewPos.copy(pos).applyMatrix4(cam.matrixWorld).project(cam);
    const { x, y, z } = this._viewPos;
    return Number.isFinite(x + y + z) && z > -1 && z < 1 && Math.abs(x) <= 4 && Math.abs(y) <= 4;
  }

  /** Face anchor matrix is usable (no NaNs). Copying it gives left/right, depth and head size together. */
  _faceMatrixOk(m) {
    const e = m?.elements;
    if (!e || e.length < 16) return false;
    for (let i = 0; i < 16; i++) if (!Number.isFinite(e[i])) return false;
    return true;
  }

  /**
   * Once per frame. While a face is tracked the rig copies the face anchor itself, so the head moves
   * left/right, in depth, and turns with the video face, and grows when the face comes closer.
   * Otherwise the rig is the fixed overlay (Manual-mode frame) and the model stays visible.
   */
  _updateTrackRig() {
    const rig = this.trackRig;
    const g = this.faceAnchor?.group;
    if (!rig || !g || this._suspendRigUpdate) return;
    rig.visible = true;

    const follow = !!(this._follow() && this._everTracked);
    let onFace = false;
    if (follow && this._faceMatrixOk(g.matrix)) {
      rig.matrix.copy(g.matrix);
      onFace = true;
      const cam = this.camera;
      if (cam) {
        cam.updateWorldMatrix(true, false);
        g.matrix.decompose(this._rigPos, this._rigQuat, this._rigScale);
        const ndc = this._viewPos.copy(this._rigPos).applyMatrix4(cam.matrixWorld).project(cam);
        this._noteFaceDebug(Number.isFinite(ndc.x + ndc.y), ndc.x, ndc.y);
      }
    } else if (follow && this._onFace) {
      // Bad frame: keep the last face pose instead of jumping back to centre.
      onFace = true;
      this._noteFaceDebug(false, this._faceDebug.ndcX, this._faceDebug.ndcY);
    } else {
      rig.matrix.copy(this._overlayRigMatrix());
      this._noteFaceDebug(false, null, null);
    }

    this._onFace = onFace;
    this._faceNudgeActive = onFace;
    rig.matrixWorldNeedsUpdate = true;
    rig.updateMatrixWorld(true);
    this._applyPlacement();
  }

  /** Latest face-tracking numbers for the character card (updated every frame). */
  _noteFaceDebug(detected, ndcX, ndcY) {
    const d = this._faceDebug;
    d.detected = !!detected;
    d.ndcX = Number.isFinite(ndcX) ? ndcX : null;
    d.ndcY = Number.isFinite(ndcY) ? ndcY : null;
    d.following = !!this._faceNudgeActive;
  }

  /**
   * Text readout: where the video face is, and where the model is placed.
   * Screen x/y are -1 (left/bottom) to 1 (right/top), 0 = panel centre.
   */
  trackingReadout() {
    const d = this._faceDebug;
    const p = this.settings.placement || {};
    const n = (v) => (Number.isFinite(Number(v)) ? Number(v).toFixed(3) : '—');
    const screen = d.ndcX == null ? '—  —' : `${n(d.ndcX)}  ${n(d.ndcY)}`;
    return [
      `Video face detected: ${d.detected ? 'yes' : 'no'}`,
      `Video face on screen (x y): ${screen}`,
      `Model following that face: ${d.detected ? 'yes' : d.following ? 'held last position' : 'centred'}`,
      `Model position (x y z): ${n(p.posX)}  ${n(p.posY)}  ${n(p.posZ)}`,
      `Model scale: ${n(p.scaleMul)}`,
      `Model on screen (x y): ${d.modelX == null ? '—  —' : `${n(d.modelX)}  ${n(d.modelY)}`}${
        d.modelX != null && (Math.abs(d.modelX) > 1 || Math.abs(d.modelY) > 1 || d.modelZ < -1 || d.modelZ > 1)
          ? '  — OFF SCREEN'
          : ''
      }`,
    ].join('\n');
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
    if (!this.hub && this._onFace) {
      // Head sits on the face anchor. The anchor already carries left/right, depth and turn,
      // and its scale is the face width, so the head covers the face instead of zooming on its own.
      this.modelPivot.position.set(0, 0.2, 0);
      this.modelPivot.rotation.set(0, 0, 0);
      this.modelPivot.scale.set(1, 1, 1);
      const root = this._modelRoot();
      if (root) {
        const s = 2 * (Number(p.scaleMul) || 1) * (this._trackedFit || 1);
        root.scale.setScalar(s);
        root.position.copy(this._rootAnchorPos).multiplyScalar(s);
      }
      this._noteModelScreen();
      return;
    }
    if (followHub) {
      // Legacy shared-tracker path: face-follow units on the anchor.
      this.modelPivot.position.set(p.posX, p.posY, p.posZ);
      this.modelPivot.rotation.set(p.rotX * deg, p.rotY * deg, p.rotZ * deg);
    } else {
      // Manual mode and per-panel tracking share this frame. Sliders move/zoom exactly as in Manual mode;
      // while a face is tracked its on-screen position and rotation are added on top.
      const u = HUB_PLACEMENT_UNIT;
      this.modelPivot.position.set(
        (Number(p.posX) || 0) * u * 2.8,
        (Number(p.posY) || 0) * u,
        -(HUB_OVERLAY_DEPTH - (Number(p.posZ) || 0) * u * 8)
      );
      if (!this.hub && this._faceNudgeActive) this.modelPivot.position.add(this._faceNudge);
      // Upright like Manual mode. The tracker's rotation is applied only when followRotation is on and the
      // quaternion is a real rotation — a bad one flips every face backwards and the model draws as nothing,
      // which drag and zoom cannot undo because the next frame sets it again.
      const useRot = !this.hub && this._faceNudgeActive && this.settings.tracking?.followRotation && this._faceQuatOk;
      if (useRot) {
        this._sliderQuat.setFromEuler(this._rigEuler.set(p.rotX * deg, p.rotY * deg, p.rotZ * deg, 'YXZ'));
        this.modelPivot.quaternion.copy(this._rigQuat).multiply(this._sliderQuat);
      } else {
        this.modelPivot.rotation.set(p.rotX * deg, p.rotY * deg, p.rotZ * deg);
      }
    }
    this.modelPivot.scale.set(1, 1, 1);
    const root = this._modelRoot();
    if (root) {
      // Panel fit (never the tracker's own scale), so zooming the crop or the slider can't shrink the model away.
      const fit = followHub ? 1 : this._fallbackFit;
      const s = 2 * (p.scaleMul || 1) * fit;
      root.scale.setScalar(s);
      // Keep the head centre exactly on the pivot whatever the scale.
      if (followHub) root.position.copy(this._rootBasePos);
      else root.position.copy(this._rootAnchorPos).multiplyScalar(s);
    }
    this._noteModelScreen();
  }

  /** Where the model's pivot actually lands on screen, after placement (not the slider numbers). */
  _noteModelScreen() {
    const cam = this.camera;
    const pivot = this.modelPivot;
    const d = this._faceDebug;
    if (!cam || !pivot) return;
    cam.updateWorldMatrix(true, false);
    pivot.updateWorldMatrix(true, false);
    const p = this._viewPos.setFromMatrixPosition(pivot.matrixWorld).project(cam);
    d.modelX = Number.isFinite(p.x) ? p.x : null;
    d.modelY = Number.isFinite(p.y) ? p.y : null;
    d.modelZ = Number.isFinite(p.z) ? p.z : null;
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