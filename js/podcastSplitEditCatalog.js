/**
 * Podcast edit parameters only. Delete this file and the edit-panel calls to remove the feature.
 * Face-follow does not import it.
 */

export const EFFECTS = Object.freeze([
  'none', 'dim', 'warm', 'cool', 'vignette', 'flash', 'zoom', 'grain',
]);

export const CAPTION_POSITIONS = Object.freeze([
  'bottom-center', 'bottom-left', 'bottom-right', 'lower-third',
  'middle-center', 'top-center', 'top-left', 'top-right',
]);

export const OVERLAY_POSITIONS = Object.freeze([
  'background', 'full', 'top-half', 'bottom-half', 'left-half', 'right-half',
  'top-banner', 'bottom-banner', 'mini-left', 'mini-right',
  'corner-tl', 'corner-tr', 'corner-bl', 'corner-br', 'pip',
]);

export const OVERLAY_KINDS = Object.freeze(['none', 'effect', 'image']);

/** Copied sizes. Not imported from the face-follow recorder. */
export const EDIT_DEVICES = Object.freeze({
  phone: { w: 1080, h: 1920 },
  'phone-landscape': { w: 1920, h: 1080 },
  tablet: { w: 1200, h: 1600 },
  'tablet-landscape': { w: 1600, h: 1200 },
  desktop: { w: 1920, h: 1080 },
  'desktop-2k': { w: 2560, h: 1440 },
  square: { w: 1080, h: 1080 },
});

const PORTRAIT = new Set(['phone', 'tablet']);
const LANDSCAPE = new Set(['desktop', 'desktop-2k', 'phone-landscape', 'tablet-landscape']);
const NO_VERTICAL_HALF = new Set(['top-half', 'bottom-half']);
const NO_SIDE_HALF = new Set(['left-half', 'right-half']);
const NO_HALF = new Set([...NO_VERTICAL_HALF, ...NO_SIDE_HALF]);

function oneOf(value, list, fallback) {
  return list.includes(value) ? value : fallback;
}

export function deviceSize(device) {
  return EDIT_DEVICES[device] || EDIT_DEVICES.desktop;
}

export function overlaysForDevice(device) {
  if (PORTRAIT.has(device)) return OVERLAY_POSITIONS.filter((id) => !NO_SIDE_HALF.has(id));
  if (LANDSCAPE.has(device)) return OVERLAY_POSITIONS.filter((id) => !NO_VERTICAL_HALF.has(id));
  return OVERLAY_POSITIONS.filter((id) => !NO_HALF.has(id));
}

export function normalizeEditOptions(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    captions: src.captions !== false,
    assets: src.assets !== false,
    videoEffects: src.videoEffects !== false,
    camera: src.camera !== false,
  };
}

/** Hide layers the editor turned off, without deleting the saved cue. */
export function presentCue(cue, options) {
  if (!cue) return null;
  const flags = normalizeEditOptions(options);
  const overlay = { ...(cue.overlay || {}) };
  const next = { ...cue, overlay };
  if (!flags.captions) next.caption = '';
  if (!flags.videoEffects) {
    next.effect = 'none';
    if (overlay.kind === 'effect') overlay.kind = 'none';
  }
  if (!flags.assets && overlay.kind === 'image') overlay.kind = 'none';
  if (!flags.camera) next.camera = -1;
  return next;
}

export function sanitizeCue(raw, device, laneCount = 1) {
  const allowed = overlaysForDevice(device);
  const maxLane = Math.max(0, laneCount - 1);
  let camera = Math.round(Number(raw?.camera));
  if (!Number.isFinite(camera) || camera < -1 || camera > maxLane) camera = -1;
  const kind = oneOf(raw?.overlay?.kind, OVERLAY_KINDS, 'none');
  const position = oneOf(raw?.overlay?.position, allowed, 'background');
  return {
    lineId: String(raw?.lineId || ''),
    camera,
    caption: String(raw?.caption || '').slice(0, 400),
    captionPos: oneOf(raw?.captionPos, CAPTION_POSITIONS, 'bottom-center'),
    effect: oneOf(raw?.effect, EFFECTS, 'none'),
    overlay: {
      kind,
      effect: oneOf(raw?.overlay?.effect, EFFECTS, 'none'),
      position,
      query: String(raw?.overlay?.query || '').slice(0, 120),
      imageUrl: String(raw?.overlay?.imageUrl || '').slice(0, 500),
      credit: String(raw?.overlay?.credit || '').slice(0, 120),
    },
  };
}

export function normalizeEdit(raw, laneCount = 1) {
  const device = EDIT_DEVICES[raw?.device] ? raw.device : 'desktop';
  const cues = (Array.isArray(raw?.cues) ? raw.cues : []).map((cue) => sanitizeCue(cue, device, laneCount));
  return { device, cues, options: normalizeEditOptions(raw?.options) };
}

/** One row per script line. Keeps a previous cue when the line id matches. */
export function syncCues(edit, lines, laneCount) {
  const device = EDIT_DEVICES[edit?.device] ? edit.device : 'desktop';
  const prev = new Map((edit?.cues || []).map((cue) => [cue.lineId, cue]));
  const cues = (lines || []).map((line) => {
    const old = prev.get(line.id);
    return sanitizeCue(
      old || { lineId: line.id, caption: line.text, camera: line.lane, overlay: { kind: 'none' } },
      device,
      laneCount
    );
  });
  return { device, cues, options: normalizeEditOptions(edit?.options) };
}

export function overlayRect(position, w, h) {
  const m = Math.round(Math.min(w, h) * 0.04);
  const miniW = Math.round(w * 0.22);
  const miniH = Math.round(h * 0.22);
  switch (position) {
    case 'top-half': return { x: 0, y: 0, w, h: Math.round(h / 2) };
    case 'bottom-half': return { x: 0, y: Math.round(h / 2), w, h: Math.round(h / 2) };
    case 'left-half': return { x: 0, y: 0, w: Math.round(w / 2), h };
    case 'right-half': return { x: Math.round(w / 2), y: 0, w: Math.round(w / 2), h };
    case 'top-banner': return { x: 0, y: 0, w, h: Math.round(h * 0.16) };
    case 'bottom-banner': return { x: 0, y: Math.round(h * 0.78), w, h: Math.round(h * 0.16) };
    case 'mini-left': return { x: m, y: m, w: miniW, h: miniH };
    case 'mini-right': return { x: w - m - miniW, y: m, w: miniW, h: miniH };
    case 'corner-tl': return { x: m, y: m, w: miniW, h: miniH };
    case 'corner-tr': return { x: w - m - miniW, y: m, w: miniW, h: miniH };
    case 'corner-bl': return { x: m, y: h - m - miniH, w: miniW, h: miniH };
    case 'corner-br': return { x: w - m - miniW, y: h - m - miniH, w: miniW, h: miniH };
    case 'pip': return { x: w - m - miniW, y: h - m - miniH, w: miniW, h: miniH };
    default: return { x: 0, y: 0, w, h };
  }
}

function captionBox(pos, w, h) {
  const pad = Math.round(Math.min(w, h) * 0.05);
  const bw = Math.round(w * 0.8);
  const bh = Math.round(Math.min(h * 0.12, 120));
  const map = {
    'bottom-center': { x: (w - bw) / 2, y: h - bh - pad },
    'bottom-left': { x: pad, y: h - bh - pad },
    'bottom-right': { x: w - bw - pad, y: h - bh - pad },
    'lower-third': { x: pad, y: h - bh * 1.8 - pad },
    'middle-center': { x: (w - bw) / 2, y: (h - bh) / 2 },
    'top-center': { x: (w - bw) / 2, y: pad },
    'top-left': { x: pad, y: pad },
    'top-right': { x: w - bw - pad, y: pad },
  };
  const at = map[pos] || map['bottom-center'];
  return { x: at.x, y: at.y, w: bw, h: bh };
}

function fillEffect(ctx, effect, x, y, w, h, elapsed) {
  if (!effect || effect === 'none' || effect === 'zoom') return;
  ctx.save();
  if (effect === 'dim') {
    ctx.fillStyle = 'rgba(0,0,0,0.55)';
    ctx.fillRect(x, y, w, h);
  } else if (effect === 'warm') {
    ctx.fillStyle = 'rgba(255,120,20,0.38)';
    ctx.fillRect(x, y, w, h);
  } else if (effect === 'cool') {
    ctx.fillStyle = 'rgba(20,70,220,0.38)';
    ctx.fillRect(x, y, w, h);
  } else if (effect === 'flash') {
    const a = elapsed < 0.35 ? 0.82 * (1 - elapsed / 0.35) : 0;
    if (a > 0.04) {
      ctx.fillStyle = `rgba(255,255,255,${a})`;
      ctx.fillRect(x, y, w, h);
    }
  } else if (effect === 'vignette') {
    const cx = x + w / 2;
    const cy = y + h / 2;
    const g = ctx.createRadialGradient(cx, cy, Math.min(w, h) * 0.2, cx, cy, Math.max(w, h) * 0.72);
    g.addColorStop(0, 'rgba(0,0,0,0)');
    g.addColorStop(1, 'rgba(0,0,0,0.72)');
    ctx.fillStyle = g;
    ctx.fillRect(x, y, w, h);
  } else if (effect === 'grain') {
    ctx.globalAlpha = 0.4;
    const n = 700;
    for (let i = 0; i < n; i++) {
      ctx.fillStyle = i % 2 ? '#fff' : '#000';
      ctx.fillRect(x + Math.random() * w, y + Math.random() * h, 3, 3);
    }
  }
  ctx.restore();
}

function drawCover(ctx, image, rect, alpha = 1) {
  if (!image?.width) return;
  const scale = Math.max(rect.w / image.width, rect.h / image.height);
  const dw = image.width * scale;
  const dh = image.height * scale;
  ctx.save();
  ctx.beginPath();
  ctx.rect(rect.x, rect.y, rect.w, rect.h);
  ctx.clip();
  ctx.globalAlpha = alpha;
  ctx.drawImage(image, rect.x + (rect.w - dw) / 2, rect.y + (rect.h - dh) / 2, dw, dh);
  ctx.restore();
}

/** `behind` draws a background photo. `front` draws every other overlay, the frame effect, and the caption. */
export function paintEditOverlays(ctx, w, h, cue, image, elapsed = 0, pass = 'front') {
  if (!cue) return;
  const overlay = cue.overlay;
  const behind = overlay?.position === 'background';
  if (pass === 'behind') {
    if (!behind || !overlay || overlay.kind === 'none') return;
    const rect = overlayRect('background', w, h);
    if (overlay.kind === 'image') drawCover(ctx, image, rect, 1);
    else fillEffect(ctx, overlay.effect, rect.x, rect.y, rect.w, rect.h, elapsed);
    return;
  }
  if (overlay && overlay.kind !== 'none' && !behind) {
    const rect = overlayRect(overlay.position, w, h);
    if (overlay.kind === 'image') drawCover(ctx, image, rect, overlay.position === 'full' ? 0.45 : 1);
    else fillEffect(ctx, overlay.effect, rect.x, rect.y, rect.w, rect.h, elapsed);
    if (overlay.kind === 'image' && overlay.credit) {
      ctx.save();
      ctx.fillStyle = 'rgba(255,255,255,0.8)';
      ctx.font = `${Math.max(10, Math.round(h * 0.018))}px system-ui, sans-serif`;
      ctx.fillText(overlay.credit, rect.x + 6, rect.y + rect.h - 8);
      ctx.restore();
    }
  }
  fillEffect(ctx, cue.effect, 0, 0, w, h, elapsed);
  const text = (cue.caption || '').trim();
  if (!text) return;
  const box = captionBox(cue.captionPos, w, h);
  ctx.save();
  ctx.fillStyle = 'rgba(0,0,0,0.55)';
  ctx.fillRect(box.x, box.y, box.w, box.h);
  ctx.fillStyle = '#fff';
  ctx.font = `${Math.max(14, Math.round(h * 0.035))}px system-ui, sans-serif`;
  ctx.textBaseline = 'middle';
  ctx.fillText(text.slice(0, 180), box.x + 10, box.y + box.h / 2, box.w - 20);
  ctx.restore();
}
