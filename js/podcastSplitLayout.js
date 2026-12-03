/**
 * Podcast split: layout presets + crop rect helpers.
 * Rects are fractions (0..1) of the uploaded source video: { x, y, w, h }.
 */

export const MAX_LANES = 4;
export const MIN_CROP = 0.05;
/** Longest side (px) of the canvas fed to face tracking (full frame uses more pixels). */
export const MAX_CROP_PX = 1280;
/** Longest side (px) of the frame fed to MindAR. 1080p stays native; 4K is halved. */
export const MAX_TRACKING_PX = 1920;
/** Each split panel crop is shrunk toward the cell center (larger face in frame). */
export const CROP_CENTER_FOCUS = 0.78;
/** Slight upward nudge so heads sit nearer the vertical middle. */
export const CROP_VERTICAL_BIAS = 0.06;

/** id -> { label, count, cols, rects } */
export const LAYOUTS = {
  full: {
    label: 'Full frame',
    count: 1,
    cols: 1,
    rects: [{ x: 0, y: 0, w: 1, h: 1 }],
  },
  cols2: {
    label: '2 columns (left / right)',
    count: 2,
    cols: 2,
    rects: [
      { x: 0, y: 0, w: 0.5, h: 1 },
      { x: 0.5, y: 0, w: 0.5, h: 1 },
    ],
  },
  rows2: {
    label: '2 rows (top / bottom)',
    count: 2,
    cols: 1,
    rects: [
      { x: 0, y: 0, w: 1, h: 0.5 },
      { x: 0, y: 0.5, w: 1, h: 0.5 },
    ],
  },
  cols3: {
    label: '3 columns',
    count: 3,
    cols: 3,
    rects: [
      { x: 0, y: 0, w: 1 / 3, h: 1 },
      { x: 1 / 3, y: 0, w: 1 / 3, h: 1 },
      { x: 2 / 3, y: 0, w: 1 / 3, h: 1 },
    ],
  },
  rows3: {
    label: '3 rows',
    count: 3,
    cols: 1,
    rects: [
      { x: 0, y: 0, w: 1, h: 1 / 3 },
      { x: 0, y: 1 / 3, w: 1, h: 1 / 3 },
      { x: 0, y: 2 / 3, w: 1, h: 1 / 3 },
    ],
  },
  grid4: {
    label: '2 x 2 grid',
    count: 4,
    cols: 2,
    rects: [
      { x: 0, y: 0, w: 0.5, h: 0.5 },
      { x: 0.5, y: 0, w: 0.5, h: 0.5 },
      { x: 0, y: 0.5, w: 0.5, h: 0.5 },
      { x: 0.5, y: 0.5, w: 0.5, h: 0.5 },
    ],
  },
  cols4: {
    label: '4 columns',
    count: 4,
    cols: 4,
    rects: [
      { x: 0, y: 0, w: 0.25, h: 1 },
      { x: 0.25, y: 0, w: 0.25, h: 1 },
      { x: 0.5, y: 0, w: 0.25, h: 1 },
      { x: 0.75, y: 0, w: 0.25, h: 1 },
    ],
  },
};

export function clampCount(n) {
  const v = Math.round(Number(n));
  if (!Number.isFinite(v)) return 2;
  return Math.max(1, Math.min(MAX_LANES, v));
}

/** Layout ids that fit the given character count. */
export function layoutIdsForCount(count) {
  const n = clampCount(count);
  return Object.keys(LAYOUTS).filter((id) => LAYOUTS[id].count === n);
}

export function defaultLayoutId(count) {
  return layoutIdsForCount(count)[0] ?? 'full';
}

export function isLayoutId(id) {
  return Object.prototype.hasOwnProperty.call(LAYOUTS, id);
}

/** Keep a rect inside the video and at least MIN_CROP in size. */
export function clampRect(rect) {
  const w = Math.min(1, Math.max(MIN_CROP, Number(rect?.w) || 1));
  const h = Math.min(1, Math.max(MIN_CROP, Number(rect?.h) || 1));
  const x = Math.min(1 - w, Math.max(0, Number(rect?.x) || 0));
  const y = Math.min(1 - h, Math.max(0, Number(rect?.y) || 0));
  return { x, y, w, h };
}

/** Raw layout cells (full width of each panel) before centering. */
export function layoutCells(layoutId) {
  const layout = LAYOUTS[layoutId] ?? LAYOUTS.full;
  return layout.rects.map((r) => ({ ...r }));
}

/** Shrink a layout cell rect toward its center — default crop for each character view. */
export function centerRectInCell(cell) {
  const r = clampRect(cell);
  const nw = r.w * CROP_CENTER_FOCUS;
  const nh = r.h * CROP_CENTER_FOCUS;
  return clampRect({
    x: r.x + (r.w - nw) / 2,
    y: Math.max(0, r.y + (r.h - nh) / 2 - r.h * CROP_VERTICAL_BIAS),
    w: nw,
    h: nh,
  });
}

/** Default per-character display regions: full layout cell (no zoom). Tracking uses full video via shared hub. */
export function layoutRects(layoutId) {
  return layoutCells(layoutId);
}

/** Optional tighter crop inside each panel (legacy “zoom face” preview). */
export function layoutRectsZoomed(layoutId) {
  return layoutCells(layoutId).map(centerRectInCell);
}

/**
 * Full-frame size for MindAR (even dimensions, optional cap at {@link MAX_TRACKING_PX}).
 */
export function trackingPixelSize(videoW, videoH) {
  const vw = videoW > 0 ? videoW : 1280;
  const vh = videoH > 0 ? videoH : 720;
  let cw = vw;
  let ch = vh;
  const scale = Math.min(1, MAX_TRACKING_PX / Math.max(cw, ch));
  cw = Math.max(2, Math.round((cw * scale) / 2) * 2);
  ch = Math.max(2, Math.round((ch * scale) / 2) * 2);
  return { width: cw, height: ch };
}

/** MindAR input size for one split panel crop (higher res than display {@link cropPixelSize}). */
export function trackingCropPixelSize(rect, videoW, videoH) {
  const { sw, sh } = cropSourceRect(rect, videoW, videoH);
  return trackingPixelSize(sw, sh);
}

/**
 * Pixel size of the cropped canvas (even numbers, longest side <= MAX_CROP_PX).
 * Falls back to 16:9 when the source size is not known yet.
 */
export function cropPixelSize(rect, videoW, videoH) {
  const vw = videoW > 0 ? videoW : 1280;
  const vh = videoH > 0 ? videoH : 720;
  const r = clampRect(rect);
  let cw = Math.max(2, r.w * vw);
  let ch = Math.max(2, r.h * vh);
  const scale = Math.min(1, MAX_CROP_PX / Math.max(cw, ch));
  cw = Math.max(2, Math.round((cw * scale) / 2) * 2);
  ch = Math.max(2, Math.round((ch * scale) / 2) * 2);
  return { width: cw, height: ch };
}

/** Source rectangle in video pixels for drawImage. */
export function cropSourceRect(rect, videoW, videoH) {
  const r = clampRect(rect);
  return {
    sx: r.x * videoW,
    sy: r.y * videoH,
    sw: r.w * videoW,
    sh: r.h * videoH,
  };
}

/** CSS aspect-ratio value for a crop (width / height in source pixels). */
export function cropAspect(rect, videoW, videoH) {
  const vw = videoW > 0 ? videoW : 1280;
  const vh = videoH > 0 ? videoH : 720;
  const r = clampRect(rect);
  return (r.w * vw) / (r.h * vh);
}
