import { base64ToArrayBuffer } from './web-realtime';

const DEFAULT_SAMPLE_RATE = 24000;
const DEFAULT_INITIAL_BUFFER_MS = 60;
const DEFAULT_MIN_SCHEDULE_MS = 48;
const DEFAULT_UNDERRUN_LOOKAHEAD_MS = 40;
const NEW_UTTERANCE_GAP_MS = 150;

export interface PcmStreamPlayerOptions {
  sampleRate?: number;
  initialBufferMs?: number;
  minScheduleMs?: number;
  underrunLookaheadMs?: number;
  onSpeakingChange?: (speaking: boolean) => void;
}

// Use the ArrayBufferLike-backed form uniformly: typed-array constructors infer
// it under the current TS DOM lib, and all runtime buffers here are plain
// ArrayBuffers, so widening the static type is sound and avoids buffer-variance
// mismatches between pendingSamples and freshly-allocated chunks.
type PcmSamples = Int16Array<ArrayBufferLike>;

function concatInt16(first: PcmSamples, second: PcmSamples): PcmSamples {
  if (first.length === 0) {
    return second;
  }
  if (second.length === 0) {
    return first;
  }

  const merged = new Int16Array(first.length + second.length);
  merged.set(first);
  merged.set(second, first.length);
  return merged;
}

export class PcmStreamPlayer {
  private readonly sampleRate: number;
  private readonly initialBufferSamples: number;
  private readonly minScheduleSamples: number;
  private readonly underrunLookaheadSec: number;
  private readonly newUtteranceGapSec: number;
  private readonly onSpeakingChange?: (speaking: boolean) => void;

  private audioContext: AudioContext | null = null;
  private nextStartTime = 0;
  private playbackStarted = false;
  private pendingSamples: PcmSamples = new Int16Array(0);
  private activeSources = new Set<AudioBufferSourceNode>();

  constructor(options: PcmStreamPlayerOptions = {}) {
    this.sampleRate = options.sampleRate ?? DEFAULT_SAMPLE_RATE;
    this.initialBufferSamples = Math.floor(
      (this.sampleRate * (options.initialBufferMs ?? DEFAULT_INITIAL_BUFFER_MS)) / 1000
    );
    this.minScheduleSamples = Math.floor(
      (this.sampleRate * (options.minScheduleMs ?? DEFAULT_MIN_SCHEDULE_MS)) / 1000
    );
    this.underrunLookaheadSec =
      (options.underrunLookaheadMs ?? DEFAULT_UNDERRUN_LOOKAHEAD_MS) / 1000;
    this.newUtteranceGapSec = NEW_UTTERANCE_GAP_MS / 1000;
    this.onSpeakingChange = options.onSpeakingChange;
  }

  enqueue(base64Pcm: string): void {
    if (!base64Pcm) {
      return;
    }

    const ctx = this.ensureContext();
    const chunk = new Int16Array(base64ToArrayBuffer(base64Pcm));
    if (chunk.length === 0) {
      return;
    }

    this.pendingSamples = concatInt16(this.pendingSamples, chunk);
    this.maybeResetForNewUtterance(ctx);

    if (!this.playbackStarted) {
      if (this.pendingSamples.length < this.initialBufferSamples) {
        return;
      }

      this.playbackStarted = true;
      this.nextStartTime = ctx.currentTime + this.underrunLookaheadSec;
    }

    this.schedulePending(ctx);
  }

  flush(): void {
    if (!this.audioContext || this.pendingSamples.length === 0) {
      return;
    }

    const ctx = this.audioContext;
    if (!this.playbackStarted) {
      this.playbackStarted = true;
      this.nextStartTime = ctx.currentTime + this.underrunLookaheadSec;
    }

    this.schedulePending(ctx, true);
  }

  stop(): void {
    this.activeSources.forEach((source) => {
      try {
        source.stop();
      } catch {
        // Ignore already-stopped sources.
      }
    });
    this.activeSources.clear();
    this.pendingSamples = new Int16Array(0);
    this.playbackStarted = false;

    if (this.audioContext) {
      this.nextStartTime = this.audioContext.currentTime;
    } else {
      this.nextStartTime = 0;
    }

    this.onSpeakingChange?.(false);
  }

  close(): void {
    this.stop();
    if (this.audioContext) {
      void this.audioContext.close();
      this.audioContext = null;
    }
  }

  private ensureContext(): AudioContext {
    if (!this.audioContext) {
      const AudioContextCtor = window.AudioContext ?? window.webkitAudioContext;
      if (!AudioContextCtor) {
        throw new Error('Web Audio API is unavailable in this browser.');
      }

      this.audioContext = new AudioContextCtor({ sampleRate: this.sampleRate });
    }

    if (this.audioContext.state === 'suspended') {
      void this.audioContext.resume();
    }

    return this.audioContext;
  }

  private maybeResetForNewUtterance(ctx: AudioContext): void {
    if (!this.playbackStarted || this.activeSources.size > 0) {
      return;
    }

    if (ctx.currentTime > this.nextStartTime + this.newUtteranceGapSec) {
      this.playbackStarted = false;
    }
  }

  private schedulePending(ctx: AudioContext, flushRemainder = false): void {
    while (
      this.pendingSamples.length >= this.minScheduleSamples ||
      (flushRemainder && this.pendingSamples.length > 0)
    ) {
      if (
        !flushRemainder &&
        this.pendingSamples.length < this.minScheduleSamples
      ) {
        break;
      }

      const sampleCount =
        flushRemainder && this.pendingSamples.length < this.minScheduleSamples
          ? this.pendingSamples.length
          : this.minScheduleSamples;

      const samples = this.pendingSamples.slice(0, sampleCount);
      this.pendingSamples = this.pendingSamples.slice(sampleCount);
      this.scheduleChunk(ctx, samples);
    }
  }

  private scheduleChunk(ctx: AudioContext, samples: Int16Array): void {
    const float32 = new Float32Array(samples.length);
    for (let index = 0; index < samples.length; index += 1) {
      float32[index] = samples[index] / 0x8000;
    }

    const audioBuffer = ctx.createBuffer(1, float32.length, this.sampleRate);
    audioBuffer.copyToChannel(float32, 0);

    const source = ctx.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(ctx.destination);

    if (this.nextStartTime < ctx.currentTime) {
      this.nextStartTime = ctx.currentTime + this.underrunLookaheadSec;
    }

    this.activeSources.add(source);
    this.onSpeakingChange?.(true);

    source.onended = () => {
      this.activeSources.delete(source);
      if (this.activeSources.size === 0) {
        this.onSpeakingChange?.(false);
      }
    };

    source.start(this.nextStartTime);
    this.nextStartTime += audioBuffer.duration;
  }
}
