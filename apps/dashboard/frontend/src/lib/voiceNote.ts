/**
 * Clinical Studio voice notes (CS4) — the pure, testable half of the mic
 * button: recorder mime selection (Safari/iOS records mp4, not webm) and the
 * upload → {audioRef, transcript} round trip. The React component owns only
 * MediaRecorder wiring and UI state.
 */

/** Preference order: webm/opus (Chrome/Firefox) → mp4 (Safari/iOS) → ogg. */
export const RECORDER_MIME_CANDIDATES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4',
  'audio/ogg;codecs=opus',
] as const;

/**
 * Pick the first mime type this browser can actually record. Returns null
 * when nothing is supported (or MediaRecorder is missing entirely) — the
 * caller falls back to typing.
 */
export function pickRecorderMimeType(
  isTypeSupported: ((type: string) => boolean) | undefined
): string | null {
  if (!isTypeSupported) return null;
  for (const candidate of RECORDER_MIME_CANDIDATES) {
    try {
      if (isTypeSupported(candidate)) return candidate;
    } catch {
      // Some engines throw on unknown types — treat as unsupported.
    }
  }
  return null;
}

export interface VoiceNoteResult {
  audioRef: string;
  transcript: string;
}

/**
 * Upload a recorded blob and get back the stored ref + editable transcript.
 * `fetcher` is injected so tests can run the round trip without a network.
 */
export async function uploadVoiceNote(
  blob: Blob,
  fetcher: (form: FormData) => Promise<{ audioRef?: unknown; transcript?: unknown }>
): Promise<VoiceNoteResult> {
  const form = new FormData();
  const extension = blob.type.includes('mp4') ? 'm4a' : blob.type.includes('ogg') ? 'ogg' : 'webm';
  form.append('audio', blob, `note.${extension}`);
  const res = await fetcher(form);
  const audioRef = typeof res.audioRef === 'string' ? res.audioRef : '';
  if (!audioRef) throw new Error('Voice note upload returned no audio reference');
  return {
    audioRef,
    transcript: typeof res.transcript === 'string' ? res.transcript : '',
  };
}
