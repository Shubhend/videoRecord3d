/**
 * Face-follow avatar: loads GLB/VRM and maps ARKit blendshapes / audio visemes to morphs.
 * Extracted from faceFollowMindar.js so multiple instances can be created (podcast split).
 */
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { applyExprMultiplier, exprGainForArkit } from './faceFollowExprControls.js';
import {
  getAppExpressionSensitivities,
  buildExprSettingsFromApp,
  getFaceTrackingLerp,
} from './faceFollowAppSettings.js';
import {
  buildMorphBindings,
  isMouthArkit,
  mouthWeightsToArkitMap,
} from './faceFollowMorphMap.js';

const MOUTH_EXPR_KEYS = ['aa', 'ih', 'ou', 'ee', 'oh'];

/** VRM presets driven by face tracking while audio owns mouth visemes. */
const FACE_VRM_EXPR_KEYS = [
  'blinkLeft',
  'blinkRight',
  'blink',
  'happy',
  'sad',
  'angry',
  'surprised',
  'relaxed',
  'lookUp',
  'lookDown',
  'lookLeft',
  'lookRight',
  'neutral',
];

/** Match record.html / avatarRig audio mouth smoothing. */
const AUDIO_MOUTH_LERP = 0.5;

/** VRoid vowel morphs only — exclude Open/Close (mth_o matches inside mth_open). */
const VROID_MOUTH_RULES = [
  { preset: 'aa', re: /fcl_mth_a$/i },
  { preset: 'ih', re: /fcl_mth_i$/i },
  { preset: 'ou', re: /fcl_mth_u$/i },
  { preset: 'ee', re: /fcl_mth_e$/i },
  { preset: 'oh', re: /fcl_mth_o$/i },
];

function clamp01(v) {
  return Math.min(1, Math.max(0, Number(v) || 0));
}

/** Keep GLB/VRM/MToon colors as authored (same idea as blender.html). */
function preserveModelMaterials(root) {
  if (!root) return;
  root.traverse((obj) => {
    if (!obj.isMesh || !obj.material) return;
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const mat of mats) {
      if (!mat) continue;
      mat.toneMapped = false;
      if (mat.map) mat.map.colorSpace = THREE.SRGBColorSpace;
      if (mat.emissiveMap) mat.emissiveMap.colorSpace = THREE.SRGBColorSpace;
    }
  });
}

/** Raw ARKit score (no clamp — gain applied later). */
function arkitScore(arkit, k) {
  return Math.max(0, Number(arkit.get(k)) || 0);
}

/** MediaPipe ARKit → VRM 1.0 / 2.x expression preset names */
function arkitToVrmExpressionWeights(arkit) {
  const g = (k) => arkitScore(arkit, k);
  const smile = (g('mouthSmileLeft') + g('mouthSmileRight')) * 0.5;
  const frown = (g('mouthFrownLeft') + g('mouthFrownRight')) * 0.5;
  const jawOpen = g('jawOpen');
  const mouthClose = g('mouthClose');

  return {
    blinkLeft: g('eyeBlinkLeft'),
    blinkRight: g('eyeBlinkRight'),
    blink: Math.max(g('eyeBlinkLeft'), g('eyeBlinkRight')),
    aa: jawOpen * 1.35 - mouthClose * 0.15,
    ih: (g('mouthUpperUpLeft') + g('mouthUpperUpRight')) * 0.65,
    ou: g('mouthPucker') * 1.25 + g('mouthFunnel') * 0.7,
    ee:
      (g('mouthStretchLeft') + g('mouthStretchRight')) * 0.65 +
      (g('mouthLeft') + g('mouthRight')) * 0.3,
    oh: g('mouthFunnel') * 0.85 + mouthClose * 0.9,
    happy: smile * 1.25 - frown * 0.12,
    sad: frown * 1.2,
    angry:
      (g('browDownLeft') + g('browDownRight')) * 0.6 +
      (g('eyeSquintLeft') + g('eyeSquintRight')) * 0.25,
    surprised: g('browInnerUp') * 1.2 + (g('eyeWideLeft') + g('eyeWideRight')) * 0.3,
    relaxed: 0.1 * (1 - jawOpen),
    lookUp: (g('eyeLookUpLeft') + g('eyeLookUpRight')) * 0.55,
    lookDown: (g('eyeLookDownLeft') + g('eyeLookDownRight')) * 0.55,
    lookLeft: (g('eyeLookOutLeft') + g('eyeLookInRight')) * 0.55,
    lookRight: (g('eyeLookInLeft') + g('eyeLookOutRight')) * 0.55,
    neutral: Math.max(0, 1 - jawOpen - smile * 0.45),
  };
}

export class FaceAvatar {
  constructor() {
    this.gltf = null;
    this.vrm = null;
    this.morphTargetMeshes = [];
    this.morphBindings = [];
    this.mappedArkitNames = new Set();
    this.vrmExprNames = new Set();
    this.smoothed = new Map();
    this.morphSmoothed = new Map();
    this.exprIntensity = 1;
    this.mouthIntensity = 1;
    this.expressionsEnabled = true;
    this.exprSettings = buildExprSettingsFromApp(getAppExpressionSensitivities());
    this.useAudioMouth = false;
    this.audioLip = null;
    /** Optional per-avatar tracking smoothing (null = Settings page value). */
    this.trackingLerp = null;
    this.vrmPresetToVrm = new Map();
    this.displayRoot = null;
    /** Cached VRoid mouth morph indices — built once in init(). */
    this._mouthMorphEntries = [];
    /** Jaw / open morphs driven mainly by mouthOpen (not O viseme). */
    this._mouthOpenMorphEntries = [];
    /** Non-mouth morph bindings for fast face tracking during audio. */
    this._faceMorphBindings = [];
  }

  _exprLerpFactor(forAudio = false) {
    if (forAudio) return AUDIO_MOUTH_LERP;
    if (this.trackingLerp != null) return this.trackingLerp;
    return getFaceTrackingLerp();
  }

  async init(loadTarget) {
    const url =
      typeof loadTarget === 'string'
        ? loadTarget
        : loadTarget?.type === 'blob'
          ? URL.createObjectURL(loadTarget.value)
          : loadTarget?.value;
    const revoke = typeof loadTarget === 'object' && loadTarget?.type === 'blob';

    const { VRMLoaderPlugin } = await import('@pixiv/three-vrm');
    const loader = new GLTFLoader();
    loader.register((parser) => new VRMLoaderPlugin(parser));
    let gltf;
    try {
      gltf = await loader.loadAsync(url);
    } finally {
      if (revoke) URL.revokeObjectURL(url);
    }

    this.gltf = gltf;
    this.vrm = gltf.userData?.vrm ?? null;
    if (this.vrm) {
      try {
        const { VRMUtils } = await import('@pixiv/three-vrm');
        VRMUtils.rotateVRM0(this.vrm);
      } catch {
        /* optional */
      }
    }

    const root = gltf.scene;
    this.displayRoot = root;
    root.traverse((object) => {
      if (object.isBone && !this.root) this.root = object;
      if (!object.isMesh) return;
      const mesh = object;
      if (mesh.morphTargetDictionary && mesh.morphTargetInfluences) {
        this.morphTargetMeshes.push(mesh);
      }
    });

    root.traverse((obj) => {
      if (!obj.isMesh) return;
      obj.frustumCulled = false;
      obj.visible = true;
    });
    preserveModelMaterials(root);

    const em = this.vrm?.expressionManager;
    if (em?.expressionMap) {
      this.vrmExprNames = new Set(Object.keys(em.expressionMap));
    } else if (em?.expressions?.length) {
      em.expressions.forEach((e) => this.vrmExprNames.add(e.expressionName));
    }
    const vrmPresetAlias = { aa: 'a', ih: 'i', ou: 'u', ee: 'e', oh: 'o' };
    for (const [arkitStyle, vrmName] of Object.entries(vrmPresetAlias)) {
      if (this.vrmExprNames.has(vrmName)) this.vrmPresetToVrm.set(arkitStyle, vrmName);
      if (this.vrmExprNames.has(arkitStyle)) this.vrmPresetToVrm.set(arkitStyle, arkitStyle);
    }

    const { entries, arkitNames } = buildMorphBindings(this.morphTargetMeshes);
    this.morphBindings = entries;
    this.mappedArkitNames = arkitNames;
    this._faceMorphBindings = entries.filter((b) => !isMouthArkit(b.arkitName));
    this._buildMouthMorphCache();

    return root;
  }

  _buildMouthMorphCache() {
    this._mouthMorphEntries = [];
    this._mouthOpenMorphEntries = [];
    const seen = new Set();
    const seenOpen = new Set();
    for (const mesh of this.morphTargetMeshes) {
      const dict = mesh.morphTargetDictionary;
      if (!dict || !mesh.morphTargetInfluences) continue;
      for (const morphName of Object.keys(dict)) {
        const idx = dict[morphName];
        const key = `${mesh.uuid}:${idx}`;
        if (this._isJawOpenMorph(morphName)) {
          if (seenOpen.has(key)) continue;
          seenOpen.add(key);
          this._mouthOpenMorphEntries.push({ mesh, idx });
          continue;
        }
        const preset = this._matchVroidMouthPreset(morphName);
        if (!preset) continue;
        if (seen.has(key)) continue;
        seen.add(key);
        this._mouthMorphEntries.push({ mesh, idx, preset });
      }
    }
  }

  _isJawOpenMorph(morphName) {
    const norm = String(morphName || '').toLowerCase();
    return /fcl_mth_open|fclmthopen|mth_open|jaw_?open|mouth_?open/i.test(norm);
  }

  /** VRoid: Fcl_MTH_A is jaw/あ — not the same as ARKit jawOpen on other meshes. */
  _isVroidVowelMorph(morphName) {
    return /^fcl_mth_[aieou]$/i.test(String(morphName || '').trim());
  }

  setExpressionOptions({
    enabled,
    intensity,
    mouthIntensity,
    exprSettings,
    useAudioMouth,
    audioLip,
    trackingLerp,
  }) {
    if (trackingLerp !== undefined) this.trackingLerp = trackingLerp;
    if (enabled != null) this.expressionsEnabled = !!enabled;
    if (intensity != null) this.exprIntensity = Math.max(0.25, Math.min(5, intensity));
    if (mouthIntensity != null) this.mouthIntensity = Math.max(0.25, Math.min(5, mouthIntensity));
    if (exprSettings) this.exprSettings = exprSettings;
    if (useAudioMouth != null) this.useAudioMouth = !!useAudioMouth;
    if (audioLip != null) this.audioLip = audioLip;
  }

  _lerpExpr(key, target, lerp) {
    const factor = lerp ?? this._exprLerpFactor();
    const prev = this.smoothed.get(key) ?? target;
    const next = prev + (target - prev) * factor;
    this.smoothed.set(key, next);
    return next;
  }

  _lerpMorph(key, target, lerp) {
    const factor = lerp ?? this._exprLerpFactor();
    const prev = this.morphSmoothed.get(key) ?? target;
    const next = prev + (target - prev) * factor;
    this.morphSmoothed.set(key, next);
    return next;
  }

  _setMorphInfluence(mesh, idx, target, lerp) {
    const factor = lerp ?? this._exprLerpFactor();
    const key = `${mesh.uuid}:inf:${idx}`;
    const smoothed = this._lerpMorph(key, target, factor);
    mesh.morphTargetInfluences[idx] = smoothed;
  }

  _setVrmExpression(name, weight) {
    const em = this.vrm?.expressionManager;
    if (!em) return;
    const vrmName = this.vrmPresetToVrm.get(name) || name;
    if (!this.vrmExprNames.has(vrmName)) return;
    const w = clamp01(weight);
    em.setValue(vrmName, this._lerpExpr(`vrm:${vrmName}`, w));
  }

  _applyMorphFromMap(arkit, { skipMouth = false, onlyMouth = false, lerp } = {}) {
    const trackLerp = lerp ?? this._exprLerpFactor(onlyMouth);

    const applyScore = (mesh, arkitName, idx, score) => {
      if (onlyMouth && !isMouthArkit(arkitName)) return;
      if (skipMouth && isMouthArkit(arkitName)) return;
      const globalGain = isMouthArkit(arkitName) ? this.mouthIntensity : this.exprIntensity;
      const gain = exprGainForArkit(arkitName, this.exprSettings, globalGain);
      const target = Math.min(1, Math.max(0, score * gain));
      this._setMorphInfluence(mesh, idx, target, trackLerp);
    };

    for (const { mesh, arkitName, idx } of this.morphBindings) {
      const score = arkit.get(arkitName);
      if (score === undefined) continue;
      applyScore(mesh, arkitName, idx, score);
    }
    for (const mesh of this.morphTargetMeshes) {
      if (!mesh.morphTargetDictionary || !mesh.morphTargetInfluences) continue;
      for (const [arkitName, score] of arkit) {
        if (this.mappedArkitNames.has(arkitName)) continue;
        const idx = mesh.morphTargetDictionary[arkitName];
        if (idx === undefined) continue;
        applyScore(mesh, arkitName, idx, score);
      }
    }
  }

  _applyMorphTargets(arkit) {
    this._applyMorphFromMap(arkit);
  }

  _applyAudioMouthMorphs(vrmWeights) {
    const arkit = mouthWeightsToArkitMap(vrmWeights);
    if (arkit.size) {
      this._applyMorphFromMap(arkit, { onlyMouth: true, lerp: AUDIO_MOUTH_LERP });
    }
    this._applyDirectMouthPresets(vrmWeights, AUDIO_MOUTH_LERP);
  }

  /** Drive morph targets named aa / ih / viseme_* directly (VRoid / custom GLB). */
  _applyDirectMouthPresets(vrmWeights, lerp) {
    const mouthLerp = lerp ?? AUDIO_MOUTH_LERP;
    for (const mesh of this.morphTargetMeshes) {
      const dict = mesh.morphTargetDictionary;
      if (!dict || !mesh.morphTargetInfluences) continue;
      for (const morphName of Object.keys(dict)) {
        const norm = morphName.toLowerCase().replace(/[\s._-]+/g, '');
        let preset = null;
        if (/fclmtha$/i.test(norm)) preset = 'aa';
        else if (/fclmthi$/i.test(norm)) preset = 'ih';
        else if (/fclmthu$/i.test(norm)) preset = 'ou';
        else if (/fclmthe$/i.test(norm)) preset = 'ee';
        else if (/fclmtho$/i.test(norm)) preset = 'oh';
        for (const key of MOUTH_EXPR_KEYS) {
          if (preset) break;
          if (norm === key || norm.endsWith(key) || norm.includes(`viseme${key}`)) {
            preset = key;
            break;
          }
        }
        if (!preset || vrmWeights[preset] == null) continue;
        const s = this.exprSettings[preset] || { enabled: true, amount: 1 };
        const audioDrive = mouthLerp >= AUDIO_MOUTH_LERP - 0.01;
        if (!s.enabled && !audioDrive) continue;
        const target = Math.min(
          1,
          vrmWeights[preset] * this.mouthIntensity * (audioDrive ? 1 : Number(s.amount) || 1)
        );
        const idx = dict[morphName];
        this._setMorphInfluence(mesh, idx, target, mouthLerp);
      }
    }
  }

  _applyVrmExpressions(vrmWeights, lerp) {
    const scaled = applyExprMultiplier(
      vrmWeights,
      this.exprSettings,
      this.exprIntensity
    );
    for (const [name, weight] of Object.entries(scaled)) {
      const w = clamp01(weight);
      const em = this.vrm?.expressionManager;
      if (!em) continue;
      const vrmName = this.vrmPresetToVrm.get(name) || name;
      if (!this.vrmExprNames.has(vrmName)) continue;
      em.setValue(vrmName, this._lerpExpr(`vrm:${vrmName}`, w, lerp));
    }
  }

  _applyLookAt(arkit) {
    const lookAt = this.vrm?.lookAt;
    if (!lookAt) return;
    const g = (k) => clamp01(arkit.get(k));
    const yawDeg =
      THREE.MathUtils.RAD2DEG *
      ((g('eyeLookOutLeft') + g('eyeLookInRight')) - (g('eyeLookInLeft') + g('eyeLookOutRight'))) *
      0.35 *
      this.exprIntensity;
    const pitchDeg =
      THREE.MathUtils.RAD2DEG *
      ((g('eyeLookUpLeft') + g('eyeLookUpRight')) - (g('eyeLookDownLeft') + g('eyeLookDownRight'))) *
      0.35 *
      this.exprIntensity;
    if (typeof lookAt.yaw === 'number') lookAt.yaw = yawDeg;
    if (typeof lookAt.pitch === 'number') lookAt.pitch = pitchDeg;
    if (typeof lookAt.applier?.applyYawPitch === 'function') {
      lookAt.applier.applyYawPitch(yawDeg, pitchDeg);
    }
  }

  _matchVroidMouthPreset(morphName) {
    const raw = String(morphName || '').trim();
    const norm = raw.toLowerCase();
    if (this._isJawOpenMorph(morphName)) return null;
    if (/neutral|_close|angry|fun|sorrow|surprise|relaxed|_up$|_down$|_large|_small|skin/i.test(norm)) {
      return null;
    }
    if (this._isVroidVowelMorph(raw)) {
      const letter = norm.slice(-1);
      return { a: 'aa', i: 'ih', u: 'ou', e: 'ee', o: 'oh' }[letter] || null;
    }
    for (const { preset, re } of VROID_MOUTH_RULES) {
      if (re.test(norm)) return preset;
    }
    const n = norm.replace(/[\s._-]+/g, '');
    if (n === 'fclmtha' || n === 'aa' || n === 'a') return 'aa';
    if (n === 'fclmthi' || n === 'ih' || n === 'i') return 'ih';
    if (n === 'fclmthu' || n === 'ou' || n === 'u') return 'ou';
    if (n === 'fclmthe' || n === 'ee' || n === 'e') return 'ee';
    if (n === 'fclmtho' || n === 'oh' || n === 'o') return 'oh';
    return null;
  }

  /** Fast mouth apply — cached morphs + VRM only (same idea as avatarRig.setMouthOverride). */
  _applyAudioMouthCached(mouth) {
    const scaled = {};
    const jawOpen = clamp01(mouth.mouthOpen ?? 0);
    for (const key of MOUTH_EXPR_KEYS) {
      scaled[key] = clamp01((mouth[key] || 0) * this.mouthIntensity);
    }
    scaled.aa = clamp01(Math.max(scaled.aa, jawOpen * 0.55));

    for (const { mesh, idx } of this._mouthOpenMorphEntries) {
      const target = clamp01(jawOpen * this.mouthIntensity * 0.85);
      const cur = mesh.morphTargetInfluences[idx] || 0;
      mesh.morphTargetInfluences[idx] =
        cur + (target - cur) * AUDIO_MOUTH_LERP;
    }

    let dominant = MOUTH_EXPR_KEYS[0];
    let dominantV = scaled[dominant] || 0;
    for (const key of MOUTH_EXPR_KEYS) {
      if ((scaled[key] || 0) > dominantV) {
        dominantV = scaled[key];
        dominant = key;
      }
    }

    for (const { mesh, idx, preset } of this._mouthMorphEntries) {
      const base = scaled[preset] || 0;
      const target = preset === dominant ? base : base * 0.12;
      const cur = mesh.morphTargetInfluences[idx] || 0;
      mesh.morphTargetInfluences[idx] =
        cur + (target - cur) * AUDIO_MOUTH_LERP;
    }

    const em = this.vrm?.expressionManager;
    if (!em) return;
    for (const key of MOUTH_EXPR_KEYS) {
      const vrmName = this.vrmPresetToVrm.get(key) || key;
      if (!this.vrmExprNames.has(vrmName)) continue;
      const base = scaled[key];
      const target = key === dominant ? base : base * 0.12;
      const prev = em.getValue(vrmName) ?? 0;
      em.setValue(vrmName, prev + (target - prev) * AUDIO_MOUTH_LERP);
    }
  }

  /** Mouth from audio — one lightweight pass per frame (record.html style). */
  updateAudioLipSync() {
    if (!this.useAudioMouth || !this.audioLip?.enabled || !this.audioLip.isPlaying()) {
      return;
    }
    this._applyAudioMouthCached(this.audioLip.getMouthWeights());
  }

  /**
   * Live face (eyes, brows, smile…) while audio drives mouth — cached bindings only.
   */
  updateFaceExpressionsLive(blendshapes) {
    if (!this.expressionsEnabled || !blendshapes?.categories?.length) return;

    const arkit = new Map();
    for (const cat of blendshapes.categories) {
      arkit.set(cat.categoryName, cat.score);
    }

    for (const { mesh, arkitName, idx } of this._faceMorphBindings) {
      const score = arkit.get(arkitName);
      if (score === undefined) continue;
      const gain = exprGainForArkit(arkitName, this.exprSettings, this.exprIntensity);
      const target = Math.min(1, Math.max(0, score * gain));
      this._setMorphInfluence(mesh, idx, target);
    }

    const scaled = applyExprMultiplier(
      arkitToVrmExpressionWeights(arkit),
      this.exprSettings,
      this.exprIntensity
    );
    for (const name of FACE_VRM_EXPR_KEYS) {
      const weight = scaled[name];
      if (weight === undefined) continue;
      this._setVrmExpression(name, weight);
    }
    this._applyLookAt(arkit);
  }

  updateBlendshapes(blendshapes) {
    if (!blendshapes?.categories) return;

    const arkit = new Map();
    for (const cat of blendshapes.categories) {
      arkit.set(cat.categoryName, cat.score);
    }

    const vrmWeights = arkitToVrmExpressionWeights(arkit);
    const audioMouth =
      this.useAudioMouth && this.audioLip?.enabled && this.audioLip.isPlaying();

    if (!this.expressionsEnabled && !audioMouth) return;

    if (audioMouth) {
      if (this.expressionsEnabled) {
        this._applyMorphFromMap(arkit, { skipMouth: true });
        const scaled = applyExprMultiplier(vrmWeights, this.exprSettings, this.exprIntensity);
        for (const [name, weight] of Object.entries(scaled)) {
          if (MOUTH_EXPR_KEYS.includes(name)) continue;
          this._setVrmExpression(name, weight);
        }
        this._applyLookAt(arkit);
      }
      return;
    }

    this._applyMorphTargets(arkit);
    this._applyVrmExpressions(vrmWeights);
    this._applyLookAt(arkit);
  }

  fadeExpressions() {
    for (const key of [...this.smoothed.keys()]) {
      const prev = this.smoothed.get(key);
      const next = prev * 0.85;
      this.smoothed.set(key, next);
      if (next < 0.01) this.smoothed.delete(key);
    }
    const em = this.vrm?.expressionManager;
    if (em) {
      for (const name of this.vrmExprNames) {
        try {
          em.setValue(name, 0);
        } catch {
          /* skip */
        }
      }
    }
  }

  updateVrm(delta) {
    if (this.vrm?.update) this.vrm.update(delta);
  }
}
