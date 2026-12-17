/**
 * ASR Adapter
 * Wraps OpenAI Realtime API transcription events for consistent interface
 */

import { EventEmitter } from 'events';
import { createLogger } from '../../../../packages/common/src/logger';

const logger = createLogger('asr-adapter');

export interface ASRConfig {
  endpointingSilenceMs: number; // Default 700ms
  partialIntervalMs: number; // Default 100-200ms
  sampleRate: number; // 8000 for mulaw
}

export class ASRAdapter extends EventEmitter {
  private config: ASRConfig;
  private partialText: string = '';
  private lastSpeechTimestamp: number = 0;
  private partialCount: number = 0;

  constructor(config: Partial<ASRConfig> = {}) {
    super();
    this.config = {
      endpointingSilenceMs: config.endpointingSilenceMs || 700,
      partialIntervalMs: config.partialIntervalMs || 150,
      sampleRate: config.sampleRate || 8000,
    };

    logger.info('ASR Adapter initialized', {
      endpointingSilenceMs: this.config.endpointingSilenceMs,
      partialIntervalMs: this.config.partialIntervalMs,
    });
  }

  /**
   * Called when OpenAI Realtime API emits transcript delta (partial)
   */
  onTranscriptDelta(delta: string, timestamp: number) {
    this.partialText += delta;
    this.lastSpeechTimestamp = timestamp;
    this.partialCount++;

    logger.debug('ASR partial delta', {
      delta,
      partialText: this.partialText,
      partialCount: this.partialCount,
    });

    this.emit('partial', this.partialText, timestamp);
  }

  /**
   * Called when OpenAI Realtime API emits transcript completed (final)
   */
  onTranscriptComplete(transcript: string, timestamp: number) {
    logger.info('ASR final transcript', {
      transcript,
      partialCount: this.partialCount,
      duration: timestamp - this.lastSpeechTimestamp,
    });

    this.emit('final', transcript, timestamp);
    
    // Reset for next turn
    this.reset();
  }

  /**
   * Check if silence threshold reached (for fallback mode)
   * OpenAI Realtime API handles this internally with server-side VAD
   */
  checkEndpointing(currentTimestamp: number): boolean {
    if (this.lastSpeechTimestamp === 0) return false;
    const silenceDuration = currentTimestamp - this.lastSpeechTimestamp;
    return silenceDuration >= this.config.endpointingSilenceMs;
  }

  /**
   * Reset state for new turn
   */
  reset() {
    this.partialText = '';
    this.partialCount = 0;
    // Don't reset lastSpeechTimestamp - used for endpointing check
  }

  /**
   * Get current partial text
   */
  getCurrentPartial(): string {
    return this.partialText;
  }

  /**
   * Get configuration
   */
  getConfig(): ASRConfig {
    return { ...this.config };
  }
}

