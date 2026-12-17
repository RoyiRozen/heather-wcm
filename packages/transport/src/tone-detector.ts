/**
 * Phone tones on 8 kHz µ-law audio, 20 ms at a time: the voicemail beep,
 * ringing after a transfer, a busy signal, the three rising "not in service"
 * tones (SIT), and fax tones. Pure (Goertzel energies per frame, no FFT, no
 * clock): a test can feed generated tones and assert what comes out.
 *
 * A tone is reported when it ENDS (a beep is only known to be a beep once it
 * stops), except SIT, which is reported when its third tone ends.
 */
import { decodeMulawToPcm16 } from './mulaw';

export type ToneKind = 'beep' | 'ringback' | 'busy' | 'sit' | 'fax';
export interface DetectedTone {
  kind: ToneKind;
  hz: number;
  durationMs: number;
}

const SAMPLE_RATE = 8_000;
const FRAME_MS = 20;
const BINS = [350, 400, 425, 440, 480, 500, 600, 620, 700, 800, 850, 914, 950, 1000, 1100, 1200, 1300, 1371, 1400, 1500, 1600, 1777, 1800, 2000, 2100];
const SIT_HZ = [914, 1371, 1777];
/** Frames quieter than this (RMS on a 0..1 scale) carry no tone. */
const MIN_TONE_RMS = 0.01;
const SINGLE_TONE_RATIO = 0.55;
const DUAL_TONE_RATIO = 0.65;

/** Goertzel power of `freq`, normalized so a pure sine at `freq` scores about 1. */
function toneRatio(samples: Int16Array, freq: number, sumSquares: number): number {
  const n = samples.length;
  const coeff = 2 * Math.cos((2 * Math.PI * freq) / SAMPLE_RATE);
  let s1 = 0;
  let s2 = 0;
  for (let i = 0; i < n; i += 1) {
    const s0 = samples[i] + coeff * s1 - s2;
    s2 = s1;
    s1 = s0;
  }
  const power = s1 * s1 + s2 * s2 - coeff * s1 * s2;
  return sumSquares > 0 ? power / ((n / 2) * sumSquares) : 0;
}

type FrameClass = { kind: 'single'; hz: number } | { kind: 'dual'; pair: 'ringback' | 'busy' } | null;

export function classifyToneFrame(pcm: Int16Array): FrameClass {
  let sumSquares = 0;
  for (let i = 0; i < pcm.length; i += 1) sumSquares += pcm[i] * pcm[i];
  const rms = Math.sqrt(sumSquares / Math.max(1, pcm.length)) / 32768;
  if (rms < MIN_TONE_RMS) return null;
  const ratios = new Map<number, number>();
  let best = { hz: 0, ratio: 0 };
  for (const hz of BINS) {
    const ratio = toneRatio(pcm, hz, sumSquares);
    ratios.set(hz, ratio);
    if (ratio > best.ratio) best = { hz, ratio };
  }
  const pair = (a: number, b: number) => (ratios.get(a) ?? 0) + (ratios.get(b) ?? 0);
  if (pair(440, 480) >= DUAL_TONE_RATIO && (ratios.get(440) ?? 0) > 0.2 && (ratios.get(480) ?? 0) > 0.2) return { kind: 'dual', pair: 'ringback' };
  if (pair(480, 620) >= DUAL_TONE_RATIO && (ratios.get(480) ?? 0) > 0.2 && (ratios.get(620) ?? 0) > 0.2) return { kind: 'dual', pair: 'busy' };
  if (best.ratio >= SINGLE_TONE_RATIO) return { kind: 'single', hz: best.hz };
  return null;
}

function sameClass(a: FrameClass, b: FrameClass): boolean {
  if (!a || !b) return false;
  if (a.kind === 'single' && b.kind === 'single') return Math.abs(a.hz - b.hz) <= 60;
  return a.kind === 'dual' && b.kind === 'dual' && a.pair === b.pair;
}

export class ToneDetector {
  private run: { cls: Exclude<FrameClass, null>; frames: number; gapFrames: number } | null = null;
  private frame = 0;
  private sit: Array<{ hz: number; endFrame: number }> = [];

  /** One 20 ms µ-law frame (base64 from Twilio, or raw bytes). Returns tones that just ended. */
  processFrame(mulaw: Buffer | string): DetectedTone[] {
    const bytes = typeof mulaw === 'string' ? Buffer.from(mulaw, 'base64') : mulaw;
    this.frame += 1;
    const cls = classifyToneFrame(decodeMulawToPcm16(bytes));
    if (this.run && sameClass(this.run.cls, cls)) {
      this.run.frames += 1 + this.run.gapFrames;
      this.run.gapFrames = 0;
      return [];
    }
    if (this.run && !cls && this.run.gapFrames < 1) {
      // Allow one odd frame inside a tone.
      this.run.gapFrames += 1;
      return [];
    }
    const ended = this.run ? this.finish(this.run) : [];
    this.run = cls ? { cls, frames: 1, gapFrames: 0 } : null;
    return ended;
  }

  /** Flush a tone still sounding (end of call). */
  flush(): DetectedTone[] {
    const ended = this.run ? this.finish(this.run) : [];
    this.run = null;
    return ended;
  }

  private finish(run: { cls: Exclude<FrameClass, null>; frames: number }): DetectedTone[] {
    const durationMs = run.frames * FRAME_MS;
    if (run.cls.kind === 'dual') {
      if (run.cls.pair === 'ringback' && durationMs >= 1_200) return [{ kind: 'ringback', hz: 440, durationMs }];
      if (run.cls.pair === 'busy' && durationMs >= 300 && durationMs <= 700) return [{ kind: 'busy', hz: 480, durationMs }];
      return [];
    }
    const hz = run.cls.hz;
    const sitIndex = SIT_HZ.findIndex((s) => Math.abs(s - hz) <= 60);
    if (sitIndex >= 0 && durationMs >= 200 && durationMs <= 450) {
      this.sit = this.sit.filter((s) => this.frame - s.endFrame <= 50);
      this.sit.push({ hz: SIT_HZ[sitIndex], endFrame: this.frame });
      const last = this.sit.slice(-3).map((s) => s.hz);
      if (last.length === 3 && last[0] === 914 && last[1] === 1371 && last[2] === 1777) {
        this.sit = [];
        return [{ kind: 'sit', hz: 1777, durationMs }];
      }
      return [];
    }
    if (Math.abs(hz - 1100) <= 60 && durationMs >= 400 && durationMs <= 800) return [{ kind: 'fax', hz: 1100, durationMs }];
    if (Math.abs(hz - 2100) <= 60 && durationMs >= 800) return [{ kind: 'fax', hz: 2100, durationMs }];
    if (durationMs >= 150 && durationMs <= 2_000) return [{ kind: 'beep', hz, durationMs }];
    return [];
  }
}
