/**
 * Podcast edit parameters only. Delete this file and the edit-panel calls to remove the feature.
 * Face-follow does not import it.
 */

//  'none', 'dim', 'warm', 'cool', 'vignette', 'flash', 'zoom', 'grain',

export const EFFECTS = Object.freeze([
  'none', 'flash', 'zoom',
]);

//  'bottom-left', 'bottom-right', 'lower-third', 'middle-center', 'top-center', 'top-left', 'top-right',

export const CAPTION_POSITIONS = Object.freeze([
  'bottom-center',
  
]);

// 'left-half', 'right-half', 'top-banner', 'bottom-banner',

export const OVERLAY_POSITIONS = Object.freeze([
  'background', 'full', 'top-half', 'bottom-half',
  'corner-bl', 'corner-br', 'pip',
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
const NO_VERTICAL_HALF = new Set(['top-half', 'bottom-half']);
const NO_SIDE_HALF = new Set(['left-half', 'right-half']);
const NO_HALF = new Set([...NO_VERTICAL_HALF, ...NO_SIDE_HALF]);

function oneOf(value, list, fallback) {
  return list.includes(value) ? value : fallback;
}

export function deviceSize(device) {
  return EDIT_DEVICES[device] || EDIT_DEVICES.desktop;
}

const DEVICE_ALIASES = {
  mobile: 'phone',
  portrait: 'phone',
  vertical: 'phone',
  landscape: 'phone-landscape',
  '2k': 'desktop-2k',
  hd: 'desktop',
};

/** Job links may send a device id, a label, or "1080x1920". Unknown values return "". */
export function resolveEditDevice(value) {
  const key = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[_\s]+/g, '-')
    .replace(/×/g, 'x');
  if (!key) return '';
  if (EDIT_DEVICES[key]) return key;
  if (DEVICE_ALIASES[key]) return DEVICE_ALIASES[key];
  const size = key.match(/^(\d+)x(\d+)$/);
  if (!size) return '';
  const w = Number(size[1]);
  const h = Number(size[2]);
  const hit = Object.entries(EDIT_DEVICES).find(([, box]) => box.w === w && box.h === h);
  return hit ? hit[0] : '';
}

export function overlaysForDevice(device) {
  if (PORTRAIT.has(device)) return OVERLAY_POSITIONS.filter((id) => !NO_SIDE_HALF.has(id));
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
  const position = oneOf(raw?.overlay?.position, allowed, 'pip');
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

function roundRect(ctx, x, y, w, h, r) {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function wrapCaptionLines(ctx, text, maxWidth) {
  const words = String(text || '').split(/\s+/).filter(Boolean);
  const lines = [];
  let current = '';
  words.forEach((word) => {
    const trial = current ? `${current} ${word}` : word;
    if (current && ctx.measureText(trial).width > maxWidth) {
      lines.push(current);
      current = word;
    } else current = trial;
  });
  if (current) lines.push(current);
  if (lines.length <= 2) return lines;
  let last = lines[1];
  while (last.length > 1 && ctx.measureText(`${last}…`).width > maxWidth) last = last.slice(0, -1).trimEnd();
  return [lines[0], `${last}…`];
}

function boxesOverlap(a, b) {
  if (!a || !b) return false;
  const pad = 10;
  return a.x < b.x + b.w + pad && a.x + a.w + pad > b.x && a.y < b.y + b.h + pad && a.y + a.h + pad > b.y;
}

function placeCaption(pos, boxW, boxH, w, h, blocked) {
  const margin = Math.round(Math.min(w, h) * 0.055);
  const cx = (w - boxW) / 2;
  const spots = {
    'bottom-center': { x: cx, y: h - boxH - margin },
    'bottom-left': { x: margin, y: h - boxH - margin },
    'bottom-right': { x: w - boxW - margin, y: h - boxH - margin },
    'lower-third': { x: margin, y: h - boxH - margin * 2.4 },
    'middle-center': { x: cx, y: (h - boxH) / 2 },
    'top-center': { x: cx, y: margin },
    'top-left': { x: margin, y: margin },
    'top-right': { x: w - boxW - margin, y: margin },
  };
  const first = spots[pos] || spots['bottom-center'];
  const order = [
    first,
    spots['bottom-center'],
    spots['top-center'],
    spots['bottom-left'],
    spots['top-left'],
  ];
  for (const at of order) {
    const box = { x: at.x, y: at.y, w: boxW, h: boxH };
    if (!boxesOverlap(box, blocked)) return box;
  }
  return { x: first.x, y: first.y, w: boxW, h: boxH };
}

function paintCaption(ctx, w, h, cue) {
  const text = String(cue?.caption || '').replace(/\s+/g, ' ').trim();
  if (!text) return;
  const size = Math.max(16, Math.round(Math.min(w, h) * 0.038));
  const weight = 600;
  ctx.save();
  ctx.font = `${weight} ${size}px "Segoe UI", system-ui, sans-serif`;
  ctx.letterSpacing = `${Math.max(0.2, size * 0.02)}px`;
  const maxText = Math.round(w * 0.68);
  const lines = wrapCaptionLines(ctx, text, maxText);
  if (!lines.length) {
    ctx.restore();
    return;
  }
  const lineH = Math.round(size * 1.28);
  const padX = Math.round(size * 0.85);
  const padY = Math.round(size * 0.5);
  const textW = Math.max(...lines.map((line) => ctx.measureText(line).width));
  const boxW = Math.ceil(textW + padX * 2);
  const boxH = lines.length * lineH + padY * 2;
  const overlay = cue.overlay?.kind && cue.overlay.kind !== 'none'
    ? overlayRect(cue.overlay.position, w, h)
    : null;
  const box = placeCaption(cue.captionPos, boxW, boxH, w, h, overlay);
  const radius = Math.round(size * 0.45);
  ctx.shadowColor = 'rgba(0,0,0,0.45)';
  ctx.shadowBlur = Math.round(size * 0.7);
  ctx.shadowOffsetY = Math.round(size * 0.15);
  roundRect(ctx, box.x, box.y, box.w, box.h, radius);
  ctx.fillStyle = 'rgba(8, 10, 14, 0.78)';
  ctx.fill();
  ctx.shadowColor = 'transparent';
  ctx.strokeStyle = 'rgba(255,255,255,0.16)';
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.fillStyle = '#f4f7fb';
  ctx.textBaseline = 'top';
  ctx.textAlign = 'left';
  lines.forEach((line, i) => {
    ctx.fillText(line, box.x + padX, box.y + padY + i * lineH);
  });
  ctx.restore();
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
  }
  fillEffect(ctx, cue.effect, 0, 0, w, h, elapsed);
  paintCaption(ctx, w, h, cue);
}
