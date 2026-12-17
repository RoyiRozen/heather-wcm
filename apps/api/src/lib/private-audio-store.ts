/**
 * Private audio storage (Nov 17, 2026, architecture review: "recordings are
 * public files").
 *
 * Call recordings and clinician voice memos were uploaded to Vercel Blob with
 * `access: 'public'`, at predictable paths
 * (`call-recording-<CallSid>-<RecordingSid>.mp3`): anyone holding or guessing
 * a URL could play a patient's call, no login, no audit row. The authenticated
 * playback proxies already existed; the files behind them were public.
 *
 * Now:
 *  - new audio is uploaded with `access: 'private'`, readable only with our
 *    server's Blob token, so it plays only through the audited proxies;
 *  - if the store refuses private uploads (a store created as public-only),
 *    a call recording falls back to a `twilio-recording:<RecordingSid>`
 *    locator: we never delete recordings from Twilio, so its own copy is
 *    streamed through the same proxy (the review's long-term recommendation).
 *    Nothing ever falls back to a public file;
 *  - PRIVATE_AUDIO_STORAGE=false restores the old public uploads (escape
 *    hatch only).
 *
 * Readers understand every locator ever written: local files, private blobs,
 * Twilio recordings, and legacy public blob URLs (until those are migrated by
 * scripts/migrate-public-audio-to-private.ts).
 */
import path from 'path';
import { createLogger } from '../../../../packages/common/src/logger';
import { fetchTwilioMediaSafely } from './discharge-photos/media-fetch';

const logger = createLogger('private-audio-store');

export const TWILIO_RECORDING_PREFIX = 'twilio-recording:';

export function isPrivateAudioStorageEnabled(): boolean {
  const v = process.env.PRIVATE_AUDIO_STORAGE?.trim().toLowerCase();
  return !(v === 'false' || v === '0' || v === 'off');
}

/** Is this locator a legacy public Blob URL (playable by anyone holding it)? */
export function isPublicBlobLocator(locator: string): boolean {
  return /^https:\/\/[^/]+\.public\.blob\.vercel-storage\.com\//i.test(locator);
}

const RECORDING_SID = /^RE[0-9a-f]{32}$/i;

/** A Twilio recording locator, only for a well-formed RecordingSid. */
export function twilioRecordingLocator(recordingSid: string | null | undefined): string | null {
  return recordingSid && RECORDING_SID.test(recordingSid) ? `${TWILIO_RECORDING_PREFIX}${recordingSid}` : null;
}

/**
 * Store audio privately. Returns the locator to save on the row.
 * `twilioRecordingSid`: for a call recording, the fallback when the Blob
 * store refuses private files. Without one, a refusal throws (never public).
 */
export async function storePrivateAudio(input: {
  pathname: string;
  buffer: Buffer;
  contentType: string;
  twilioRecordingSid?: string | null;
}): Promise<string> {
  const { put } = await import('@vercel/blob');
  if (!isPrivateAudioStorageEnabled()) {
    const blob = await put(input.pathname, input.buffer, { access: 'public', contentType: input.contentType });
    return blob.url;
  }
  try {
    const blob = await put(input.pathname, input.buffer, {
      access: 'private',
      contentType: input.contentType,
      addRandomSuffix: true,
    });
    return blob.url;
  } catch (error) {
    const fallback = twilioRecordingLocator(input.twilioRecordingSid);
    logger.error('Private Blob upload refused', error, {
      callflowEvent: 'audio_store.private_upload_failed',
      pathname: input.pathname,
      fallback: fallback ? 'twilio_recording' : 'none',
    });
    if (fallback) return fallback;
    throw error;
  }
}

/** Read stored audio by locator. Null when it cannot be read. */
export async function readStoredAudio(
  locator: string,
  options: { localDir: string; localPrefix: string; defaultContentType: string }
): Promise<{ bytes: Buffer; contentType: string } | null> {
  if (locator.startsWith(options.localPrefix)) {
    const fs = await import('fs');
    const filename = path.basename(locator.slice(options.localPrefix.length));
    try {
      const bytes = await fs.promises.readFile(path.join(options.localDir, filename));
      return { bytes, contentType: options.defaultContentType };
    } catch {
      return null;
    }
  }

  if (locator.startsWith(TWILIO_RECORDING_PREFIX)) {
    const recordingSid = locator.slice(TWILIO_RECORDING_PREFIX.length);
    const accountSid = process.env.TWILIO_ACCOUNT_SID?.trim();
    if (!RECORDING_SID.test(recordingSid) || !accountSid) return null;
    try {
      const fetched = await fetchTwilioMediaSafely(
        `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Recordings/${recordingSid}.mp3`,
        { maxBytes: 64 * 1024 * 1024, timeoutMs: 120_000 }
      );
      return { bytes: fetched.buffer, contentType: 'audio/mpeg' };
    } catch (error) {
      logger.error('Could not read a Twilio-held recording', error, { recordingSid });
      return null;
    }
  }

  if (/\.private\.blob\.vercel-storage\.com\//i.test(locator)) {
    const { get } = await import('@vercel/blob');
    const result = await get(locator, { access: 'private' });
    if (!result || result.statusCode !== 200) return null;
    const bytes = Buffer.from(await new Response(result.stream).arrayBuffer());
    return { bytes, contentType: result.blob.contentType || options.defaultContentType };
  }

  // Legacy public Blob URL: still readable until migrated.
  const upstream = await fetch(locator);
  if (!upstream.ok) return null;
  return {
    bytes: Buffer.from(await upstream.arrayBuffer()),
    contentType: upstream.headers.get('content-type') || options.defaultContentType,
  };
}
