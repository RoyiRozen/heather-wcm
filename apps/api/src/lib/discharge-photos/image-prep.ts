/** Prepare metadata-free discharge photos for the model and clinician dashboard. */
export type ImagePrepErrorCode = 'unsupported_type' | 'heic_unsupported' | 'corrupt' | 'processor_unavailable';

export class ImagePrepError extends Error {
  readonly code: ImagePrepErrorCode;
  constructor(code: ImagePrepErrorCode) {
    super(code);
    this.name = 'ImagePrepError';
    this.code = code;
  }
}

export type SniffedImageType = 'jpeg' | 'png' | 'webp' | 'gif' | 'heic' | 'unknown';

const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'mif1', 'msf1']);

function ascii(buffer: Buffer, start: number, end: number): string {
  return buffer.subarray(start, end).toString('latin1');
}

/** The image type from its first bytes (magic numbers). Never trusts a declared type. */
export function sniffImageType(buffer: Buffer): SniffedImageType {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return 'unknown';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpeg';
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'png';
  if (buffer.length >= 12 && ascii(buffer, 0, 4) === 'RIFF' && ascii(buffer, 8, 12) === 'WEBP') return 'webp';
  if (ascii(buffer, 0, 4) === 'GIF8') return 'gif';
  if (buffer.length >= 12 && ascii(buffer, 4, 8) === 'ftyp') {
    // ftyp box: size (4), 'ftyp', major brand (4), minor version (4), compatible brands (4 each).
    const boxSize = buffer.readUInt32BE(0);
    const end = Math.min(buffer.length, boxSize >= 16 ? boxSize : 16, 64);
    if (HEIC_BRANDS.has(ascii(buffer, 8, 12))) return 'heic';
    for (let at = 16; at + 4 <= end; at += 4) {
      if (HEIC_BRANDS.has(ascii(buffer, at, at + 4))) return 'heic';
    }
  }
  return 'unknown';
}

// ============================================================================
// sharp, loaded once
// ============================================================================

type SharpFactory = (input: Buffer, options?: Record<string, unknown>) => SharpPipeline;
interface SharpPipeline {
  rotate(): SharpPipeline;
  resize(options: Record<string, unknown>): SharpPipeline;
  jpeg(options: Record<string, unknown>): SharpPipeline;
  toBuffer(): Promise<Buffer>;
}

async function defaultSharpLoader(): Promise<SharpFactory | null> {
  try {
    const m = await import('sharp');
    const sharp = ((m as unknown as { default?: unknown }).default ?? m) as unknown;
    return typeof sharp === 'function' ? (sharp as SharpFactory) : null;
  } catch {
    return null;
  }
}

let sharpLoader: () => Promise<SharpFactory | null> = defaultSharpLoader;
let sharpPromise: Promise<SharpFactory | null> | null = null;

function loadSharp(): Promise<SharpFactory | null> {
  sharpPromise ??= sharpLoader().catch(() => null);
  return sharpPromise;
}

/**
 * Tests only: replace how sharp is loaded (`null` restores the real loader).
 * The cached instance is dropped either way.
 */
export function setSharpLoaderForTests(loader: (() => Promise<unknown>) | null): void {
  sharpLoader = loader ? (loader as () => Promise<SharpFactory | null>) : defaultSharpLoader;
  sharpPromise = null;
}

// ============================================================================
// Preparing
// ============================================================================

const MAX_EDGE = 2048;
const JPEG_QUALITY = 85;
/**
 * Decompression-bomb cap: sharp refuses to decode an input larger than this
 * many pixels (a tiny file can declare a huge canvas). 50 MP is well above any
 * phone camera page photo.
 */
export const MAX_INPUT_PIXELS = 50_000_000;

/** sharp's refusal for an input over `limitInputPixels`. */
function isPixelLimitError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  return /pixel limit/i.test(message);
}

/** Decode, strip metadata and resize the image before releasing any bytes. */
export async function prepareImageForModel(input: {
  buffer: Buffer;
  contentType: string;
}): Promise<{ buffer: Buffer; contentType: 'image/jpeg' | 'image/png' | 'image/webp'; converted: boolean; usedSharp: boolean }> {
  const type = sniffImageType(input.buffer);
  if (type === 'unknown' || type === 'gif') throw new ImagePrepError('unsupported_type');

  const sharp = await loadSharp();
  if (!sharp) throw new ImagePrepError('processor_unavailable');

  try {
    // .jpeg() writes no EXIF/ICC/XMP unless .withMetadata() is called; keep it that way.
    // Both prepareImageForModel and prepareImageForDisplay run through here.
    const out = await sharp(input.buffer, { failOn: 'none', limitInputPixels: MAX_INPUT_PIXELS })
      .rotate()
      .resize({ width: MAX_EDGE, height: MAX_EDGE, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: JPEG_QUALITY })
      .toBuffer();
    return { buffer: out, contentType: 'image/jpeg', converted: true, usedSharp: true };
  } catch (err) {
    // An oversized canvas is corrupt input whatever its type (never "convert it elsewhere").
    if (isPixelLimitError(err)) throw new ImagePrepError('corrupt');
    throw new ImagePrepError(type === 'heic' ? 'heic_unsupported' : 'corrupt');
  }
}

/** The image for a staff member's screen: the same pipeline, so EXIF never reaches a browser even if the processor fails. */
export async function prepareImageForDisplay(input: {
  buffer: Buffer;
  contentType: string;
}): Promise<{ buffer: Buffer; contentType: string }> {
  const prepared = await prepareImageForModel(input);
  return { buffer: prepared.buffer, contentType: prepared.contentType };
}
