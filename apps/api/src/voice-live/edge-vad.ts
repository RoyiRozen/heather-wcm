/**
 * Edge barge-in at the Twilio boundary (Wave 3.3).
 *
 * On GPT-Live the model stops itself when the patient speaks — there is no
 * cancel to send, and none of the Realtime engine's barge-in machinery
 * (debounce, lockout, playback-tail grace, response queues) is ported.
 *
 * What remains is physics: audio already forwarded is sitting in Twilio's
 * playout buffer and will keep playing after the model goes quiet. If GPT-Live
 * delivers output faster than real time — as Realtime does — that buffer is
 * seconds long and the patient hears Heather talking over them. If it paces at
 * real time, the buffer is tiny and this rarely fires.
 *
 * Which of those is true is **Q1, still unanswered** (`docs/GPT_LIVE_PROTOCOL_NOTES.md`).
 * The preflight measures it. The code is the same either way; only the default
 * threshold would change, so this is written once and tuned later rather than
 * guessed at now.
 */

import { LocalVad } from '../../../../packages/transport/src/local-vad';
import { createLogger } from '../../../../packages/common/src/logger';

const logger = createLogger('voice-live-edge-vad');

/**
 * Minimum audio already forwarded but not yet played before a clear is worth
 * sending. Below this the buffer drains faster than the round trip, so a clear
 * would only risk chopping the tail of a word.
 */
export function getEdgeClearMinBufferMs(): number {
  const configured = parseInt(process.env.VOICE_LIVE_EDGE_CLEAR_MIN_BUFFER_MS || '200', 10);
  return Number.isFinite(configured) && configured >= 0 ? configured : 200;
}

export interface EdgeVadOptions {
  sessionId: string;
  /** Total ms of audio forwarded to Twilio. */
  getAudioSentMs: () => number;
  /** Total ms Twilio has confirmed played, via mark acks. */
  getAudioPlaybackMs: () => number;
  /** Send `{event:"clear"}` and reset the mark/playback accounting. */
  clearTwilioBuffer: () => void;
  minBufferMs?: number;
}

/**
 * Watches inbound µ-law frames and flushes Twilio's buffer when the patient
 * starts speaking over audio that is still queued. Nothing else — it does not
 * cancel anything upstream, because on this engine there is nothing to cancel.
 */
export class EdgeVad {
  private readonly vad: LocalVad;
  private readonly options: EdgeVadOptions;
  private clearCount = 0;

  constructor(options: EdgeVadOptions) {
    this.options = options;
    this.vad = new LocalVad();
    this.vad.on('speech_started', () => this.onSpeechStarted());
  }

  /** Feed one base64 µ-law frame from Twilio. */
  processFrame(base64Audio: string, now: number = Date.now()): void {
    this.vad.processBase64Frame(base64Audio, now);
  }

  private onSpeechStarted(): void {
    const bufferedMs = this.options.getAudioSentMs() - this.options.getAudioPlaybackMs();
    const threshold = this.options.minBufferMs ?? getEdgeClearMinBufferMs();

    if (bufferedMs <= threshold) {
      // Nothing meaningful queued: the model's own stop is enough.
      return;
    }

    this.clearCount += 1;
    logger.info('Patient spoke over queued audio; flushing Twilio buffer', {
      callflowEvent: 'voice.barge_in.detected',
      sessionId: this.options.sessionId,
      source: 'edge_vad',
      bufferedMs,
      thresholdMs: threshold,
      clearCount: this.clearCount,
    });
    this.options.clearTwilioBuffer();
  }

  getClearCount(): number {
    return this.clearCount;
  }

  /** Close any in-flight utterance without emitting (teardown). */
  reset(): void {
    this.vad.reset();
  }
}
