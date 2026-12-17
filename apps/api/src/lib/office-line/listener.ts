/**
 * The line listener for office calls (OFFICE_PHONE_NAV_MODE shadow/on): hears
 * every inbound 20 ms frame so the line tracker knows what is on the line,
 * WITHOUT sending any of it to Heather's voice model.
 *
 *  - an energy segmenter cuts speech into lines (and cuts unbroken sound such
 *    as hold music every 8 s so transcripts keep flowing);
 *  - each line is transcribed by an injectable function (default: OpenAI's
 *    transcription API, usage recorded as `office_call_listener`);
 *  - quiet and long unbroken sound are reported as they last;
 *  - phone tones (beep, ringing, busy, "not in service", fax) are reported.
 *
 * Never throws into the call: a failed transcription is an empty line.
 */
import OpenAI, { toFile } from 'openai';
import { decodeMulawToPcm16, mulawFrameRms, pcm16ToWav, upsample8kTo16k } from '../../../../../packages/transport/src/mulaw';
import { ToneDetector, type ToneKind } from '../../../../../packages/transport/src/tone-detector';
import { recordLlmUsage, usageFromRealtime } from '../../../../../packages/models/src/llm-usage';

export interface LineListenerSink {
  heard(text: string, atMs: number, durationMs: number, overMusic: boolean): void;
  quiet(quietMs: number, atMs: number): void;
  music(continuousMs: number, atMs: number): void;
  tone(kind: ToneKind, atMs: number): void;
}

export type LineTranscribe = (wav16k: Buffer) => Promise<string>;

export interface LineListenerOptions {
  transcribe: LineTranscribe;
  /** RMS (0..1) at or above which a frame counts as sound. */
  rmsThreshold?: number;
  /** Quiet that ends a line. */
  endSilenceMs?: number;
  /** Longest line before a forced cut (hold music never pauses). */
  maxSegmentMs?: number;
  /** Lines with less sound than this (clicks, coughs) are not transcribed. */
  minSegmentMs?: number;
}

const FRAME_MS = 20;
/** A pause this long breaks "unbroken sound"; speech has them every phrase, music rarely. */
const SPEECH_GAP_MS = 150;
const QUIET_REPORT_EVERY_MS = 500;
const MUSIC_REPORT_AT_MS = [3_000, 6_000, 10_000];
const MUSIC_REPORT_EVERY_MS = 5_000;

export class LineListener {
  private readonly tones = new ToneDetector();
  private readonly threshold: number;
  private readonly endSilenceMs: number;
  private readonly maxSegmentMs: number;
  private readonly minSegmentMs: number;
  private segment: { startMs: number; chunks: Buffer[]; hadMusic: boolean; voicedMs: number } | null = null;
  private quietRunMs = 0;
  private soundRunMs = 0;
  private gapMs = 0;
  private nextMusicReport = 0;
  private queue: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(private readonly sink: LineListenerSink, private readonly opts: LineListenerOptions) {
    this.threshold = opts.rmsThreshold ?? 0.006;
    this.endSilenceMs = opts.endSilenceMs ?? 700;
    this.maxSegmentMs = opts.maxSegmentMs ?? 8_000;
    this.minSegmentMs = opts.minSegmentMs ?? 300;
  }

  /** One Twilio media payload (base64 µ-law, 20 ms) received at `atMs`. */
  pushFrame(base64: string, atMs: number): void {
    if (this.closed) return;
    const bytes = Buffer.from(base64, 'base64');
    for (const tone of this.tones.processFrame(bytes)) this.sink.tone(tone.kind, atMs);
    const loud = mulawFrameRms(bytes) >= this.threshold;
    if (loud) this.onSound(bytes, atMs);
    else this.onQuiet(bytes, atMs);
    if (this.segment && atMs - this.segment.startMs >= this.maxSegmentMs) this.endSegment(atMs, true);
  }

  /** Wait for transcriptions already queued (tests, end of call). */
  async drain(): Promise<void> {
    await this.queue;
  }

  close(): void {
    this.closed = true;
  }

  private onSound(bytes: Buffer, atMs: number): void {
    this.quietRunMs = 0;
    this.soundRunMs += FRAME_MS + (this.gapMs < SPEECH_GAP_MS ? this.gapMs : 0);
    this.gapMs = 0;
    if (!this.segment) this.segment = { startMs: atMs, chunks: [], hadMusic: false, voicedMs: 0 };
    this.segment.chunks.push(bytes);
    this.segment.voicedMs += FRAME_MS;
    if (this.soundRunMs >= MUSIC_REPORT_AT_MS[0]) this.segment.hadMusic = true;
    this.reportMusic(atMs);
  }

  private onQuiet(bytes: Buffer, atMs: number): void {
    this.gapMs += FRAME_MS;
    if (this.gapMs >= SPEECH_GAP_MS) {
      this.soundRunMs = 0;
      this.nextMusicReport = 0;
    }
    const before = this.quietRunMs;
    this.quietRunMs += FRAME_MS;
    if (this.segment) {
      this.segment.chunks.push(bytes);
      if (this.quietRunMs >= this.endSilenceMs) this.endSegment(atMs, false);
    }
    if (Math.floor(this.quietRunMs / QUIET_REPORT_EVERY_MS) > Math.floor(before / QUIET_REPORT_EVERY_MS)) {
      this.sink.quiet(this.quietRunMs, atMs);
    }
  }

  private reportMusic(atMs: number): void {
    const due =
      this.nextMusicReport < MUSIC_REPORT_AT_MS.length
        ? MUSIC_REPORT_AT_MS[this.nextMusicReport]
        : MUSIC_REPORT_AT_MS[MUSIC_REPORT_AT_MS.length - 1] + (this.nextMusicReport - MUSIC_REPORT_AT_MS.length + 1) * MUSIC_REPORT_EVERY_MS;
    if (this.soundRunMs >= due) {
      this.nextMusicReport += 1;
      this.sink.music(this.soundRunMs, atMs);
    }
  }

  private endSegment(atMs: number, forced: boolean): void {
    const segment = this.segment;
    this.segment = null;
    if (!segment) return;
    const durationMs = atMs - segment.startMs;
    // A click padded with trailing quiet is not a line: count only the sound in it.
    if (segment.voicedMs < this.minSegmentMs) return;
    const pcm8k = decodeMulawToPcm16(Buffer.concat(segment.chunks));
    const wav = pcm16ToWav(upsample8kTo16k(pcm8k), 16_000);
    const overMusic = forced || segment.hadMusic;
    this.queue = this.queue.then(async () => {
      let text = '';
      try {
        text = (await this.opts.transcribe(wav)).trim();
      } catch {
        text = '';
      }
      if (text && !this.closed) this.sink.heard(text, atMs, durationMs, overMusic);
    });
  }
}

/** OpenAI's transcription API, usage recorded as `office_call_listener` (tied to the call). */
export function openAiLineTranscriber(input: { sessionId: string | null; patientId: string | null; client?: OpenAI }): LineTranscribe {
  const model = process.env.OFFICE_CALL_LISTENER_MODEL?.trim() || 'gpt-4o-transcribe';
  const client = input.client ?? new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  return async (wav) => {
    const startedAt = Date.now();
    try {
      const file = await toFile(wav, 'line.wav', { type: 'audio/wav' });
      const result = (await client.audio.transcriptions.create({
        file,
        model,
        prompt: 'A phone call to a medical office: a phone menu, a hold message, a voicemail greeting, or a receptionist.',
      } as any)) as { text?: string; usage?: unknown };
      recordLlmUsage({
        feature: 'office_call_listener',
        model,
        usage: usageFromRealtime(result.usage as any),
        status: 'ok',
        latencyMs: Date.now() - startedAt,
        sessionId: input.sessionId,
        patientId: input.patientId,
      });
      return result.text ?? '';
    } catch {
      recordLlmUsage({ feature: 'office_call_listener', model, status: 'error', latencyMs: Date.now() - startedAt, sessionId: input.sessionId, patientId: input.patientId });
      return '';
    }
  };
}
