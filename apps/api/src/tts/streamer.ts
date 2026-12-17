/**
 * TTS Streamer
 * Manages audio chunk streaming with cancellation support for barge-in
 */

import { EventEmitter } from 'events';
import { createLogger } from '../../../../packages/common/src/logger';

const logger = createLogger('tts-streamer');

export interface TTSStreamerConfig {
  targetChunkMs: number; // Target chunk duration in milliseconds
  maxQueueDurationMs: number; // Max queue duration before backpressure
  sampleRate: number; // Audio sample rate (8000 for mulaw)
}

export class TTSStreamer extends EventEmitter {
  private config: TTSStreamerConfig;
  private chunkQueue: Buffer[] = [];
  private isCancelled: boolean = false;
  private isPlaying: boolean = false;
  private sessionId: string;
  private totalChunksReceived: number = 0;
  private totalChunksPlayed: number = 0;
  private totalChunksCancelled: number = 0;

  constructor(sessionId: string, config: Partial<TTSStreamerConfig> = {}) {
    super();
    this.sessionId = sessionId;
    this.config = {
      targetChunkMs: config.targetChunkMs || 200,
      // OpenAI sends audio faster than real-time; Twilio buffers internally.
      // Since we forward every chunk directly to Twilio via sendAudioToTwilio,
      // the queue here is purely for tracking. Use a large max to avoid
      // false backpressure drops that spam logs with misleading "cancelled" counts.
      maxQueueDurationMs: config.maxQueueDurationMs || 30000,
      sampleRate: config.sampleRate || 8000,
    };

    logger.info('TTS Streamer initialized', {
      sessionId,
      config: this.config,
    });
  }

  /**
   * Receive audio delta from OpenAI Realtime API
   */
  onAudioDelta(base64Audio: string, timestamp: number) {
    if (this.isCancelled) {
      logger.debug('Ignoring audio delta - cancelled', {
        sessionId: this.sessionId,
      });
      return;
    }

    const audioBuffer = Buffer.from(base64Audio, 'base64');
    this.totalChunksReceived++;

    // Check for backpressure
    const currentQueueMs = this.getQueueDurationMs();
    if (currentQueueMs > this.config.maxQueueDurationMs) {
      logger.warn('⚠️  Backpressure detected - applying mitigation', {
        sessionId: this.sessionId,
        queueMs: currentQueueMs,
        maxMs: this.config.maxQueueDurationMs,
        queueSize: this.chunkQueue.length,
      });

      // Drop oldest chunks to reduce queue to half of max duration
      const targetQueueMs = this.config.maxQueueDurationMs / 2;
      let droppedCount = 0;

      while (this.getQueueDurationMs() > targetQueueMs && this.chunkQueue.length > 1) {
        this.chunkQueue.shift();
        droppedCount++;
        this.totalChunksCancelled++;
      }

      if (droppedCount > 0) {
        logger.warn('Dropped oldest chunks due to backpressure', {
          sessionId: this.sessionId,
          droppedCount,
          newQueueMs: this.getQueueDurationMs(),
          newQueueSize: this.chunkQueue.length,
        });

        this.emit('backpressure', {
          sessionId: this.sessionId,
          droppedCount,
          queueMs: this.getQueueDurationMs(),
          timestamp,
        });
      }
    }

    // Add to queue
    this.chunkQueue.push(audioBuffer);

    // Emit chunk immediately for low latency
    this.emit('chunk', {
      audio: audioBuffer,
      timestamp,
      queueSize: this.chunkQueue.length,
      queueDurationMs: this.getQueueDurationMs(),
    });

    this.totalChunksPlayed++;

    if (!this.isPlaying) {
      this.isPlaying = true;
      this.emit('playback_started', {
        sessionId: this.sessionId,
        timestamp,
      });
    }
  }

  /**
   * Audio playback completed
   */
  onAudioDone() {
    logger.info('🔊 TTS audio complete', {
      sessionId: this.sessionId,
      totalChunksReceived: this.totalChunksReceived,
      totalChunksPlayed: this.totalChunksPlayed,
      totalChunksCancelled: this.totalChunksCancelled,
    });

    this.isPlaying = false;
    this.emit('playback_done', {
      sessionId: this.sessionId,
      timestamp: Date.now(),
    });
  }

  /**
   * Cancel all pending audio (for barge-in)
   */
  cancel() {
    const queueSize = this.chunkQueue.length;
    const queueDurationMs = this.getQueueDurationMs();

    logger.info('🚫 TTS cancelled - clearing queue', {
      sessionId: this.sessionId,
      queueSize,
      queueDurationMs,
      totalChunksReceived: this.totalChunksReceived,
      totalChunksPlayed: this.totalChunksPlayed,
    });

    this.isCancelled = true;
    this.totalChunksCancelled += queueSize;
    this.chunkQueue = [];
    this.isPlaying = false;

    this.emit('cancelled', {
      sessionId: this.sessionId,
      chunksDropped: queueSize,
      durationDroppedMs: queueDurationMs,
      timestamp: Date.now(),
    });
  }

  /**
   * Reset for new turn
   */
  reset() {
    logger.debug('Resetting TTS streamer', {
      sessionId: this.sessionId,
    });

    this.isCancelled = false;
    this.isPlaying = false;
    this.chunkQueue = [];
    // Don't reset counters - they're cumulative for the session
  }

  /**
   * Get queue duration in milliseconds
   * Estimate based on mulaw 8kHz: 8000 bytes/sec = 8 bytes/ms
   */
  getQueueDurationMs(): number {
    const totalBytes = this.chunkQueue.reduce((sum, buf) => sum + buf.length, 0);
    // For mulaw 8kHz: 1 byte = 1 sample, 8000 samples/sec
    return (totalBytes / this.config.sampleRate) * 1000;
  }

  /**
   * Get queue size in bytes
   */
  getQueueSize(): number {
    return this.chunkQueue.reduce((sum, buf) => sum + buf.length, 0);
  }

  /**
   * Check if currently playing
   */
  getIsPlaying(): boolean {
    return this.isPlaying;
  }

  /**
   * Check if cancelled
   */
  getIsCancelled(): boolean {
    return this.isCancelled;
  }

  /**
   * Get statistics
   */
  getStats() {
    return {
      totalChunksReceived: this.totalChunksReceived,
      totalChunksPlayed: this.totalChunksPlayed,
      totalChunksCancelled: this.totalChunksCancelled,
      currentQueueSize: this.chunkQueue.length,
      currentQueueDurationMs: this.getQueueDurationMs(),
      isPlaying: this.isPlaying,
      isCancelled: this.isCancelled,
    };
  }
}

