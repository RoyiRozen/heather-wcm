/**
 * Enrollment scan: pure size math for page photos and the camera guide
 * (PLAN section 3.15). No DOM; runs in Node tests.
 */

export interface Size {
  width: number;
  height: number;
}

/** The long edge for an uploaded page photo. */
export const PAGE_LONG_EDGE = 2048;
/** The long edge for a tray thumbnail. */
export const THUMB_LONG_EDGE = 240;

function whole(n: number): number {
  return Math.max(1, Math.round(n));
}

/**
 * Scales (width, height) so the long edge is at most `max`. Never enlarges,
 * rounds to whole pixels (at least 1), keeps the aspect ratio. A zero or bad
 * size gives 0 by 0, so the caller can treat it as "nothing to draw".
 */
export function fitLongEdge(width: number, height: number, max = PAGE_LONG_EDGE): Size {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return { width: 0, height: 0 };
  }
  const long = Math.max(width, height);
  if (long <= max) return { width: whole(width), height: whole(height) };
  const scale = max / long;
  return { width: whole(width * scale), height: whole(height * scale) };
}

/** The thumbnail size for a photo: fitLongEdge with a 240 px long edge. */
export function thumbSize(width: number, height: number, max = THUMB_LONG_EDGE): Size {
  return fitLongEdge(width, height, max);
}

/** Letter paper, portrait: 8.5 by 11. */
export const GUIDE_ASPECT = 8.5 / 11;
export const GUIDE_MAX_WIDTH = 0.86;
export const GUIDE_MAX_HEIGHT = 0.78;

/**
 * The camera guide rectangle inside a stage of (width, height): the 8.5 by 11
 * aspect ratio, at most 86 percent of the width and 78 percent of the height,
 * as large as those allow. Whole pixels.
 */
export function guideSize(stageWidth: number, stageHeight: number): Size {
  if (!Number.isFinite(stageWidth) || !Number.isFinite(stageHeight) || stageWidth <= 0 || stageHeight <= 0) {
    return { width: 0, height: 0 };
  }
  const maxW = stageWidth * GUIDE_MAX_WIDTH;
  const maxH = stageHeight * GUIDE_MAX_HEIGHT;
  if (maxW / maxH > GUIDE_ASPECT) {
    return { width: Math.round(maxH * GUIDE_ASPECT), height: Math.round(maxH) };
  }
  return { width: Math.round(maxW), height: Math.round(maxW / GUIDE_ASPECT) };
}
