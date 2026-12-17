/**
 * Enrollment scan: turn a photo (a picked file or a camera frame) into the
 * JPEG the server reads (PLAN section 3.15). Browser only; not unit-tested.
 *
 * Every photo is decoded (with the EXIF orientation applied), drawn at most
 * 2048 px on the long edge and re-encoded as JPEG 0.85. The re-encode drops
 * every bit of metadata, GPS included. A 240 px thumbnail (JPEG 0.7) is made
 * beside it. Everything temporary is released before returning.
 */
import { fitLongEdge, thumbSize } from './image-size';
import { MAX_PAGE_BYTES } from './upload-policy';
import type { NormalizedImage } from './types';

export type ImagePrepareErrorKind = 'heic_unsupported' | 'too_large' | 'decode_failed';

/** A photo that cannot be sent. `kind` is the page's local error. */
export class ImagePrepareError extends Error {
  readonly kind: ImagePrepareErrorKind;
  constructor(kind: ImagePrepareErrorKind) {
    super(`Page photo could not be prepared: ${kind}`);
    this.name = 'ImagePrepareError';
    this.kind = kind;
  }
}

const PAGE_QUALITY = 0.85;
const THUMB_QUALITY = 0.7;
const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'mif1', 'msf1']);

function ascii(bytes: Uint8Array, start: number, length: number): string {
  let out = '';
  for (let i = start; i < start + length && i < bytes.length; i += 1) out += String.fromCharCode(bytes[i]);
  return out;
}

/** True for an ISO-BMFF header (`ftyp` box) whose major or a compatible brand is a HEIC brand. */
export function isHeicHeader(bytes: Uint8Array): boolean {
  if (bytes.length < 12 || ascii(bytes, 4, 4) !== 'ftyp') return false;
  if (HEIC_BRANDS.has(ascii(bytes, 8, 4))) return true;
  for (let offset = 16; offset + 4 <= bytes.length; offset += 4) {
    if (HEIC_BRANDS.has(ascii(bytes, offset, 4))) return true;
  }
  return false;
}

interface Decoded {
  source: CanvasImageSource;
  width: number;
  height: number;
  release(): void;
}

async function decode(blob: Blob): Promise<Decoded> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' });
      return { source: bitmap, width: bitmap.width, height: bitmap.height, release: () => bitmap.close() };
    } catch {
      // Fall through to an <img>, which applies the EXIF orientation when drawn.
    }
  }
  const url = URL.createObjectURL(blob);
  const img = new Image();
  const release = () => {
    URL.revokeObjectURL(url);
    img.removeAttribute('src');
  };
  try {
    img.src = url;
    await img.decode();
  } catch (error) {
    release();
    throw error;
  }
  return { source: img, width: img.naturalWidth, height: img.naturalHeight, release };
}

function emptyCanvas(canvas: HTMLCanvasElement): void {
  canvas.width = 0;
  canvas.height = 0;
}

/** Draws `source` at (width, height) on a new white canvas. The caller empties it. */
function drawCanvas(source: CanvasImageSource | null, width: number, height: number, fill = '#FFFFFF'): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    emptyCanvas(canvas);
    throw new ImagePrepareError('decode_failed');
  }
  ctx.fillStyle = fill;
  ctx.fillRect(0, 0, width, height);
  if (source) ctx.drawImage(source, 0, 0, width, height);
  return canvas;
}

async function toJpeg(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
  if (!blob) throw new ImagePrepareError('decode_failed');
  return blob;
}

/** A plain grey thumbnail for a photo the browser could not open (the server decides about it). */
async function placeholderThumb(): Promise<Blob> {
  const canvas = drawCanvas(null, 180, 240, '#E5E7EB');
  try {
    return await toJpeg(canvas, THUMB_QUALITY);
  } finally {
    emptyCanvas(canvas);
  }
}

/**
 * Draws the source ONCE onto the full-size canvas, encodes it, then makes the
 * thumbnail from that same canvas. For a camera, both therefore come from the
 * one frame that was captured (drawing the video twice could give a later or
 * blank frame for the thumbnail).
 */
async function encodeSource(source: CanvasImageSource, width: number, height: number): Promise<NormalizedImage> {
  const full = fitLongEdge(width, height);
  if (full.width === 0) throw new ImagePrepareError('decode_failed');
  const thumb = thumbSize(width, height);
  const fullCanvas = drawCanvas(source, full.width, full.height);
  let thumbCanvas: HTMLCanvasElement | null = null;
  try {
    const blob = await toJpeg(fullCanvas, PAGE_QUALITY);
    if (blob.size > MAX_PAGE_BYTES) throw new ImagePrepareError('too_large');
    thumbCanvas = drawCanvas(fullCanvas, thumb.width, thumb.height);
    const thumbBlob = await toJpeg(thumbCanvas, THUMB_QUALITY);
    return { blob, thumb: thumbBlob, width: full.width, height: full.height, normalized: true };
  } finally {
    emptyCanvas(fullCanvas);
    if (thumbCanvas) emptyCanvas(thumbCanvas);
  }
}

/**
 * Normalizes a picked or pasted photo. Throws `ImagePrepareError`:
 * `heic_unsupported` for a HEIC photo this browser cannot open, `too_large`
 * for an unopenable photo over 8 MB. Any other unopenable photo is sent as it
 * is (`normalized: false`) and the server decides.
 */
export async function normalizeImageFile(blob: Blob): Promise<NormalizedImage> {
  let heic = false;
  try {
    heic = isHeicHeader(new Uint8Array(await blob.slice(0, 32).arrayBuffer()));
  } catch {
    heic = false;
  }
  let decoded: Decoded | null = null;
  try {
    decoded = await decode(blob);
    return await encodeSource(decoded.source, decoded.width, decoded.height);
  } catch (error) {
    if (error instanceof ImagePrepareError && error.kind === 'too_large') throw error;
    if (heic) throw new ImagePrepareError('heic_unsupported');
    if (blob.size > MAX_PAGE_BYTES) throw new ImagePrepareError('too_large');
    let thumb: Blob;
    try {
      thumb = await placeholderThumb();
    } catch {
      thumb = new Blob([], { type: 'image/jpeg' });
    }
    return { blob, thumb, width: 0, height: 0, normalized: false };
  } finally {
    decoded?.release();
  }
}

/** Captures the current camera frame, whole (never cropped to the guide). */
export async function captureVideoFrame(video: HTMLVideoElement): Promise<NormalizedImage> {
  const width = video.videoWidth;
  const height = video.videoHeight;
  if (!width || !height) throw new ImagePrepareError('decode_failed');
  return encodeSource(video, width, height);
}
