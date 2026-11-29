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
import { cropPixelSize, cropSourceRect } from './podcastSplitLayout.js';
import { laneSensitivities, laneTrackingLerp } from './podcastSplitConfig.js';
import { PodcastLanePlacementDrag } from './podcastSplitLaneDrag.js';

/** Distance (m) from MindAR camera when pinning the anchor (non-hub lanes only). */
const MANUAL_ANCHOR_DEPTH = 0.52;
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
    this.placementDrag = null;
    this._onPlacementDragChange = null;
    this._headFollowQuat = new THREE.Quaternion();
  }

  _ensureTransparentRenderer() {
    if (!this.renderer) return;
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.toneMapping = THREE.NoToneMapping;
    if ('toneMappingExposure' in this.renderer) this.renderer.toneMappingExposure = 1;
    this.renderer.domElement.style.background = 'transparent';
    if (this.scene) this.scene.background = null;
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
      o.visible = true;
    });
  }

  /** When hub + followFace: copy head rotation from tracker, not world position (keeps model on screen). */
  _applyHubHeadRotation() {
    if (!this.hub || !this.settings.followFace || !this.hub.hasFace() || !this.modelPivot) return;
    const hubAnchor = this.hub.faceAnchor?.group;
    if (!hubAnchor) return;
    hubAnchor.updateWorldMatrix(true, false);
    const deg = Math.PI / 180;
    const p = this.settings.placement;
    const e = new THREE.Euler().setFromQuaternion(hubAnchor.quaternion, 'YXZ');
    this.modelPivot.rotation.set(
      p.rotX * deg + e.x * 0.35,
      p.rotY * deg + e.y * 0.85,
      p.rotZ * deg + e.z * 0.35
    );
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
    gl.style.cssText = `${fill}z-index:2;pointer-events:${pe};cursor:${cursor};background:transparent;opacity:1;`;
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

  async start({ sourceVideo, displayRect, rect, mirror = false, hub = null }) {
    if (this.running) await this.stop();
    if (!sourceVideo?.videoWidth) throw new Error('Upload a video first');

    this.sourceVideo = sourceVideo;
    this.displayRect = displayRect ?? rect;
    this.rect = this.displayRect;
    this.hub = hub || null;
    this._mirrorFlip = !!mirror;

    await this._waitForContainerSize(this.viewEl);

    if (this.hub) {
      await this._startSharedHub();
      return;
    }

    const { width, height } = cropPixelSize(this.displayRect, sourceVideo.videoWidth, sourceVideo.videoHeight);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    this.cropCanvas = canvas;
    this._drawFrame();
    this._pump = setInterval(() => this._drawFrame(), 33);

    const stream = canvas.captureStream(30);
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
    this.faceAnchor.group.add(this.modelPivot);
    this.faceAnchor.group.visible = true;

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

    /** Camera child = same overlay space as face-follow sliders, scaled in {@link _applyPlacement}. */
    this.modelPivot = new THREE.Group();
    this.camera.add(this.modelPivot);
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
    this.renderer.setAnimationLoop(() => this._onLoop());
  }

  _resizeRenderer() {
    if (!this.renderer || !this.viewEl) return;
    const w = Math.max(1, this.viewEl.clientWidth);
    const h = Math.max(1, this.viewEl.clientHeight);
    this.renderer.setSize(w, h, false);
    if (this.camera) {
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
  ensureVisibleOnScreen() {
    if (this.hub) {
      Object.assign(this.settings.placement, { ...PODCAST_VISIBLE_PLACEMENT });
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
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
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
    this.viewEl.innerHTML = '';
    this.mindar = null;
    this.hub = null;
    this.renderer = null;
    this.scene = null;
    this.camera = null;
    this.faceAnchor = null;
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

  async loadModel({ initialAutoFit = false } = {}) {
    if (!this.running || !this.modelPivot) throw new Error('Start tracking first');
    const token = ++this._loadToken;
    const wantedId = this.settings.modelId;
    const source = await getModelSource(wantedId);
    this.modelMissing = !!wantedId && source.id !== wantedId;

    const avatar = new FaceAvatar();
    const sceneRoot = await avatar.init(source);
    if (token !== this._loadToken || !this.modelPivot) return null;
    if (!sceneRoot) throw new Error(`Model “${source.name || wantedId}” is empty or invalid`);

    this.modelPivot.clear();
    this.avatar = avatar;
    this.modelPivot.add(sceneRoot);
    this.modelLoaded = true;
    this.loadedModelId = source.id;
    this.settings.modelId = source.id;
    this.settings.modelName = source.name;

    const doInitialFit = initialAutoFit || !this._initialFitDone;
    if (doInitialFit) {
      Object.assign(
        this.settings.placement,
        this.hub ? { ...PODCAST_VISIBLE_PLACEMENT } : { ...PODCAST_DEFAULT_PLACEMENT }
      );
      this._initialFitDone = true;
    }
    attachModelLikeBlender(sceneRoot, { blenderScale: 2, vrm: avatar.vrm });
    if (this.hub) this._fitModelToOverlayView();
    this._trackingFace = false;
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

  _pinManualAnchor() {
    if (this.hub) return;
    const g = this.faceAnchor?.group;
    const cam = this.camera;
    if (!g || !cam || this._trackingFace) return;

    g.visible = true;
    g.matrixAutoUpdate = false;

    cam.updateWorldMatrix(true, false);
    const p = this.settings.placement;
    const depth = MANUAL_ANCHOR_DEPTH + (Number(p.posZ) || 0) * 0.008;

    const offset = new THREE.Matrix4().makeTranslation(0, 0, -depth);
    this._manualMatrix.multiplyMatrices(cam.matrixWorld, offset);
    g.matrix.copy(this._manualMatrix);
    g.updateMatrixWorld(true);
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
    if (this.hub) {
      const u = HUB_PLACEMENT_UNIT;
      this.modelPivot.position.set(
        (Number(p.posX) || 0) * u * 2.8,
        (Number(p.posY) || 0) * u,
        -(HUB_OVERLAY_DEPTH - (Number(p.posZ) || 0) * u * 8)
      );
      if (!this.settings.followFace) {
        this.modelPivot.rotation.set(p.rotX * deg, p.rotY * deg, p.rotZ * deg);
      }
    } else {
      this.modelPivot.position.set(p.posX, p.posY, p.posZ);
      if (!this.settings.followFace) {
        this.modelPivot.rotation.set(p.rotX * deg, p.rotY * deg, p.rotZ * deg);
      }
    }
    this.modelPivot.scale.set(1, 1, 1);
    const root = this._modelRoot();
    if (root) root.scale.setScalar(2 * (p.scaleMul || 1));
  }

  _applyBodyParts() {
    const root = this.avatar?.displayRoot ?? this.avatar?.vrm?.scene ?? this.avatar?.gltf?.scene;
    if (!root) return;
    const parts = this.settings.bodyParts;
    const headOnly = !!parts.headOnly;
    root.traverse((obj) => {
      if (!obj.isMesh) return;
      let visible = true;
      switch (meshKind(obj)) {
        case 'artifact':
          visible = false;
          break;
        case 'head':
          visible = parts.showHead;
          break;
        case 'hair':
          visible = parts.showHair;
          break;
        case 'body':
          visible = headOnly ? false : parts.showBody;
          break;
        case 'arms':
          visible = headOnly ? false : parts.showArms;
          break;
        case 'legs':
          visible = headOnly ? false : parts.showLegs;
          break;
        default:
          visible = headOnly ? false : parts.showBody || parts.showHead;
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

    this._viewportFitTick += 1;
    if (this._viewportFitTick % 4 === 0) {
      this.fitLaneViewport();
      if (this.hub) this._resizeRenderer();
    }

    if (this.hub) {
      this._resetOverlayCamera();
    }

    const hasFace = this._hasFaceEstimate();
    const useMindarAnchor = !this.hub && !!(this.settings.followFace && hasFace);
    this._trackingFace = useMindarAnchor;

    this.keepModelVisible();

    if (this.hub) {
      if (this.modelLoaded) {
        this._applyPlacement();
        if (this.settings.followFace && hasFace) this._applyHubHeadRotation();
      }
    } else {
      const g = this.faceAnchor?.group;
      if (g) {
        g.visible = true;
        if (useMindarAnchor) {
          g.matrixAutoUpdate = false;
        } else {
          this._pinManualAnchor();
        }
      }
    }

    const estimate = this._latestEstimate();
    const avatar = this.avatar;
    if (avatar) {
      const opts = this._expressionOptions();
      avatar.setExpressionOptions(opts);
      const audioDriving =
        opts.useAudioMouth && this.audioLip.enabled && this.audioLip.isPlaying();

      if (audioDriving) {
        avatar.updateAudioLipSync();
        if (estimate?.blendshapes && opts.enabled) {
          avatar.updateFaceExpressionsLive(estimate.blendshapes);
        }
      } else if (estimate?.blendshapes && opts.enabled) {
        avatar.updateBlendshapes(estimate.blendshapes);
      } else if (!opts.enabled && !audioDriving) {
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