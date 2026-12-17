/**
 * Local voice-activity detection / endpointing for the standalone pipeline.
 *
 * The 'realtime' and hybrid 'tts' paths rely on OpenAI's server VAD to mark
 * `speech_started` / `speech_stopped`. The standalone pipeline opens no realtime
 * session, so this module endpoints caller turns locally over the inbound µ-law
 * stream and emits the SAME two events (plus a buffered-utterance handoff the
 * STT client transcribes).
 *
 * Default engine: an energy/RMS endpointer. It's deterministic, has no model
 * warm-up, and adds negligible latency — the right first cut for 8 kHz
 * telephony, where a 16 kHz-trained neural VAD would need resampling anyway. A
 * Silero engine can be slotted in later behind `VOICE_LOCAL_VAD_ENGINE=silero`
 * (see voice-vad-config) without changing this event surface.
 *
 * Timing model: Twilio frames are ~20 ms of audio each. Rather than trust frame
 * sizes blindly, we derive each frame's duration from its decoded sample count
 * at 8 kHz, accumulating a cumulative "processed audio ms" clock used for the
 * `audioStartMs` / `audioEndMs` payloads.
 */

import { EventEmitter } from 'events';
import { mulawFrameRms } from './mulaw';
import {
  getVoiceSilenceDurationMs,
  getVoiceLocalVadRmsThreshold,
  getVoiceLocalVadEngine,
  getVoiceLocalVadSpeechOnsetMs,
  type LocalVadEngine,
} from '../../common/src/voice-vad-config';
import { createLogger } from '../../common/src/logger';

const logger = createLogger('local-vad');
const MULAW_SAMPLE_RATE = 8000;

// Upper bound on the speech-onset threshold. No human sustains speech without a
// pause for this long, so requiring more would mean onset never fires (the bug
// where a mis-set VOICE_BARGE_IN_MIN_SPEECH_MS=20000 silenced the call). Clamp
// defensively so a bad config degrades to "slightly slow onset", never "deaf".
const MAX_SANE_SPEECH_ONSET_MS = 2000;

// Opt-in RMS diagnostics (VOICE_LOCAL_VAD_DEBUG=true) — logs the observed RMS
// range vs. threshold every ~2s of audio so a mis-tuned threshold is visible
// from a live call. 100 frames * 20ms = 2s.
const VAD_DEBUG = (() => {
  const v = process.env.VOICE_LOCAL_VAD_DEBUG?.trim()?.toLowerCase();
  return v === 'true' || v === '1' || v === 'yes';
})();
const VAD_DEBUG_EVERY_N_FRAMES = 100;

export interface LocalVadConfig {
  /** Endpointer engine. Only 'energy' is implemented today; 'silero' is a seam. */
  engine: LocalVadEngine;
  /** RMS (0–1) above which a frame is speech. Defaults to the env-tuned value. */
  rmsThreshold: number;
  /** Consecutive speech duration required to confirm onset (filters coughs/clicks). */
  speechOnsetMs: number;
  /** Trailing silence that ends a turn (endpointing). */
  silenceDurationMs: number;
}

export interface LocalVadSpeechStarted {
  audioStartMs: number;
  timestamp: number;
}

export interface LocalVadSpeechStopped {
  audioEndMs: number;
  /** Raw µ-law bytes of the just-completed utterance (onset..endpoint). */
  utterance: Buffer;
  timestamp: number;
}

/**
 * Emits:
 *  - 'speech_started' (LocalVadSpeechStarted)
 *  - 'speech_stopped' (LocalVadSpeechStopped)
 */
export class LocalVad extends EventEmitter {
  private readonly config: LocalVadConfig;

  /** Cumulative ms of audio processed (the local "media clock"). */
  private processedMs = 0;
  /** True once onset is confirmed and we are inside an utterance. */
  private inSpeech = false;
  /** Run-length of contiguous speech (ms) while not yet in an utterance. */
  private candidateSpeechMs = 0;
  /** Run-length of contiguous silence (ms) while inside an utterance. */
  private trailingSilenceMs = 0;
  /** processedMs at which the current utterance's onset was confirmed. */
  private utteranceStartMs = 0;
  /** µ-law frames accumulated for the current utterance. */
  private utteranceChunks: Buffer[] = [];
  /**
   * Pre-onset rolling buffer so the confirmed utterance includes the speech that
   * triggered onset (otherwise we'd drop the first ~speechOnsetMs of audio).
   */
  private preOnsetChunks: Buffer[] = [];
  private preOnsetMs = 0;

  // Diagnostic accumulators (only used when VAD_DEBUG).
  private debugMaxRms = 0;
  private debugMinRms = Number.POSITIVE_INFINITY;
  private debugFrameCount = 0;

  constructor(config: Partial<LocalVadConfig> = {}) {
    super();
    const requestedEngine = config.engine ?? getVoiceLocalVadEngine();
    // The Silero neural engine is a planned extension point but not yet
    // implemented; fall back to the energy endpointer rather than silently
    // running a different (and untested) VAD on a live patient call.
    let engine: LocalVadEngine = requestedEngine;
    if (requestedEngine === 'silero') {
      logger.warn('Silero VAD engine not yet implemented; using energy endpointer', {});
      engine = 'energy';
    }

    // Onset uses its OWN config (NOT the barge-in debounce knob). Clamp to a
    // sane ceiling so a misconfigured value can never make the VAD deaf.
    const requestedOnsetMs = config.speechOnsetMs ?? getVoiceLocalVadSpeechOnsetMs();
    const speechOnsetMs = Math.min(requestedOnsetMs, MAX_SANE_SPEECH_ONSET_MS);
    if (speechOnsetMs !== requestedOnsetMs) {
      logger.warn('Clamped implausibly large speech-onset threshold', {
        requestedOnsetMs,
        clampedToMs: speechOnsetMs,
        maxSaneMs: MAX_SANE_SPEECH_ONSET_MS,
      });
    }

    this.config = {
      engine,
      rmsThreshold: config.rmsThreshold ?? getVoiceLocalVadRmsThreshold(),
      speechOnsetMs,
      silenceDurationMs: config.silenceDurationMs ?? getVoiceSilenceDurationMs(),
    };
  }

  /** Per-frame speech classification. Energy engine today; the seam for Silero. */
  private classifyFrame(frame: Buffer): boolean {
    // Only 'energy' is implemented; the constructor coerces 'silero' to 'energy'.
    const rms = mulawFrameRms(frame);
    this.observeRmsForDebug(rms);
    return rms >= this.config.rmsThreshold;
  }

  /**
   * Diagnostic: when VOICE_LOCAL_VAD_DEBUG is set, periodically log the observed
   * RMS range vs. the threshold. This is the fastest way to tell, from a live
   * call, whether the threshold is mis-tuned (speech sitting below it) — the
   * failure mode where onset never fires and the call dead-airs.
   */
  private observeRmsForDebug(rms: number): void {
    if (!VAD_DEBUG) return;
    this.debugMaxRms = Math.max(this.debugMaxRms, rms);
    this.debugMinRms = Math.min(this.debugMinRms, rms);
    this.debugFrameCount += 1;
    if (this.debugFrameCount >= VAD_DEBUG_EVERY_N_FRAMES) {
      logger.info('LocalVad RMS sample', {
        framesSampled: this.debugFrameCount,
        minRms: Number(this.debugMinRms.toFixed(4)),
        maxRms: Number(this.debugMaxRms.toFixed(4)),
        threshold: this.config.rmsThreshold,
        anyAboveThreshold: this.debugMaxRms >= this.config.rmsThreshold,
      });
      this.debugFrameCount = 0;
      this.debugMaxRms = 0;
      this.debugMinRms = Number.POSITIVE_INFINITY;
    }
  }

  getConfig(): LocalVadConfig {
    return { ...this.config };
  }

  /** Feed one base64-encoded µ-law frame from Twilio. */
  processBase64Frame(base64: string, now: number = Date.now()): void {
    if (!base64) return;
    const frame = Buffer.from(base64, 'base64');
    if (frame.length === 0) return;
    this.processFrame(frame, now);
  }

  /** Feed one raw µ-law frame. */
  processFrame(frame: Buffer, now: number = Date.now()): void {
    const frameMs = (frame.length / MULAW_SAMPLE_RATE) * 1000;
    this.processedMs += frameMs;

    const isSpeech = this.classifyFrame(frame);

    if (!this.inSpeech) {
      // Maintain a short pre-onset buffer so we don't clip the start of speech.
      this.preOnsetChunks.push(frame);
      this.preOnsetMs += frameMs;
      // Keep at most ~speechOnsetMs + one frame of lookback.
      while (this.preOnsetMs > this.config.speechOnsetMs + frameMs && this.preOnsetChunks.length > 1) {
        const dropped = this.preOnsetChunks.shift();
        if (dropped) this.preOnsetMs -= (dropped.length / MULAW_SAMPLE_RATE) * 1000;
      }

      if (isSpeech) {
        this.candidateSpeechMs += frameMs;
        if (this.candidateSpeechMs >= this.config.speechOnsetMs) {
          this.confirmOnset(now);
        }
      } else {
        // A gap before onset resets the candidate run.
        this.candidateSpeechMs = 0;
      }
      return;
    }

    // Inside an utterance: keep every frame, track trailing silence to endpoint.
    this.utteranceChunks.push(frame);
    if (isSpeech) {
      this.trailingSilenceMs = 0;
    } else {
      this.trailingSilenceMs += frameMs;
      if (this.trailingSilenceMs >= this.config.silenceDurationMs) {
        this.endpoint(now);
      }
    }
  }

  private confirmOnset(now: number): void {
    this.inSpeech = true;
    this.utteranceStartMs = this.processedMs - this.preOnsetMs;
    // Seed the utterance with the pre-onset lookback so no leading speech is lost.
    this.utteranceChunks = this.preOnsetChunks.slice();
    this.preOnsetChunks = [];
    this.preOnsetMs = 0;
    this.candidateSpeechMs = 0;
    this.trailingSilenceMs = 0;

    const payload: LocalVadSpeechStarted = {
      audioStartMs: Math.round(this.utteranceStartMs),
      timestamp: now,
    };
    this.emit('speech_started', payload);
  }

  private endpoint(now: number): void {
    const utterance = Buffer.concat(this.utteranceChunks);
    const audioEndMs = Math.round(this.processedMs);
    this.inSpeech = false;
    this.utteranceChunks = [];
    this.trailingSilenceMs = 0;
    this.candidateSpeechMs = 0;

    const payload: LocalVadSpeechStopped = {
      audioEndMs,
      utterance,
      timestamp: now,
    };
    this.emit('speech_stopped', payload);
  }

  /**
   * Force-close any in-flight utterance (e.g. on stream stop) so a final turn
   * isn't lost when the caller hangs up mid-sentence. No-op if not in speech.
   */
  flush(now: number = Date.now()): void {
    if (this.inSpeech) {
      this.endpoint(now);
    }
  }

  /** Drop all state without emitting (e.g. on hard session teardown). */
  reset(): void {
    this.inSpeech = false;
    this.candidateSpeechMs = 0;
    this.trailingSilenceMs = 0;
    this.utteranceChunks = [];
    this.preOnsetChunks = [];
    this.preOnsetMs = 0;
  }
}
