/**
 * Turn Manager
 * State machine for managing conversation turns and tracking latency metrics
 */

import { EventEmitter } from 'events';
import { createLogger } from '../../../../packages/common/src/logger';
import { globalMetrics } from '../metrics/latency';

const logger = createLogger('turn-manager');

export type TurnState = 'IDLE' | 'LISTENING' | 'THINKING' | 'SPEAKING';

export interface TurnMetrics {
  micToPartialMs?: number;
  partialToFinalMs?: number;
  finalToFirstTokenMs?: number;
  firstTokenToAudioMs?: number;
  bargeInReactionMs?: number;
  totalTurnMs?: number;
  hadBargeIn: boolean;
}

export interface TurnTimestamps {
  micStart?: number;
  firstPartial?: number;
  asrFinal?: number;
  firstToken?: number;
  firstAudio?: number;
  bargeIn?: number;
  turnEnd?: number;
}

export class TurnManager extends EventEmitter {
  private state: TurnState = 'IDLE';
  private currentTurnIndex: number = 0;
  private metrics: TurnMetrics = { hadBargeIn: false };
  private timestamps: TurnTimestamps = {};
  private sessionId: string;

  constructor(sessionId: string) {
    super();
    this.sessionId = sessionId;
    logger.info('Turn Manager initialized', { sessionId });
  }

  getState(): TurnState {
    return this.state;
  }

  getCurrentTurnIndex(): number {
    return this.currentTurnIndex;
  }

  getMetrics(): TurnMetrics {
    return { ...this.metrics };
  }

  /**
   * Transition to a new state
   */
  transitionTo(newState: TurnState) {
    const oldState = this.state;
    
    // Validate state transitions
    if (!this.isValidTransition(oldState, newState)) {
      logger.warn('Invalid state transition attempted', {
        sessionId: this.sessionId,
        from: oldState,
        to: newState,
        turn: this.currentTurnIndex,
      });
      return;
    }

    this.state = newState;
    
    logger.info('Turn state transition', {
      sessionId: this.sessionId,
      from: oldState,
      to: newState,
      turn: this.currentTurnIndex,
    });

    this.emit('state_change', {
      sessionId: this.sessionId,
      from: oldState,
      to: newState,
      turn: this.currentTurnIndex,
      timestamp: Date.now(),
    });
  }

  /**
   * Validate state transitions
   */
  private isValidTransition(from: TurnState, to: TurnState): boolean {
    const validTransitions: Record<TurnState, TurnState[]> = {
      // SPEAKING: AI-initiated responses (greeting) have no prior user turn.
      // THINKING: speech under Heather's audio that never became a barge-in
      // registers no mic start, yet the server still answers it.
      IDLE: ['LISTENING', 'SPEAKING', 'THINKING'],
      LISTENING: ['THINKING', 'IDLE'], // Can go back to IDLE on barge-in
      THINKING: ['SPEAKING', 'LISTENING', 'IDLE'], // Caller may interrupt before first audio is emitted
      SPEAKING: ['LISTENING', 'IDLE'], // Can be interrupted
    };

    return validTransitions[from]?.includes(to) || from === to;
  }

  /**
   * User starts speaking (mic input detected)
   */
  onMicStart() {
    this.transitionTo('LISTENING');
    this.timestamps.micStart = Date.now();
    
    logger.debug('Mic started', {
      sessionId: this.sessionId,
      turn: this.currentTurnIndex,
    });
  }

  /**
   * First ASR partial received
   */
  onASRPartial(text: string) {
    if (!this.timestamps.firstPartial) {
      this.timestamps.firstPartial = Date.now();
      
      if (this.timestamps.micStart) {
        this.metrics.micToPartialMs = this.timestamps.firstPartial - this.timestamps.micStart;
        
        logger.info('First ASR partial', {
          sessionId: this.sessionId,
          turn: this.currentTurnIndex,
          latencyMs: this.metrics.micToPartialMs,
          textPreview: text.substring(0, 50),
        });
      }
    }
  }

  /**
   * ASR final transcript received
   */
  onASRFinal(text: string) {
    this.timestamps.asrFinal = Date.now();
    
    if (this.timestamps.firstPartial) {
      this.metrics.partialToFinalMs = this.timestamps.asrFinal - this.timestamps.firstPartial;
    }
    
    logger.info('ASR final transcript', {
      sessionId: this.sessionId,
      turn: this.currentTurnIndex,
      partialToFinalMs: this.metrics.partialToFinalMs,
      transcript: text,
    });

    // Realtime server VAD answers at speech stop, so the transcript can land
    // after the reply to it is already playing. That turn stays SPEAKING.
    if (this.state !== 'SPEAKING') {
      this.transitionTo('THINKING');
    }
  }

  /**
   * The model started a reply to the caller's finished utterance. Realtime
   * server VAD creates it at speech stop, before the transcript lands; a
   * transcript dropped as noise (the caller-first "Hello." heard while the
   * greeting starts) never lands at all. Without this the turn stayed
   * LISTENING, first audio was refused (LISTENING -> SPEAKING), and the whole
   * reply played out as LISTENING.
   */
  onResponseStarted() {
    if (this.state === 'LISTENING' || this.state === 'IDLE') {
      this.transitionTo('THINKING');
    }
  }

  /**
   * First LLM token received
   */
  onLLMFirstToken(token: string) {
    if (!this.timestamps.firstToken) {
      this.timestamps.firstToken = Date.now();
      
      if (this.timestamps.asrFinal) {
        this.metrics.finalToFirstTokenMs = this.timestamps.firstToken - this.timestamps.asrFinal;
        
        logger.info('First LLM token', {
          sessionId: this.sessionId,
          turn: this.currentTurnIndex,
          latencyMs: this.metrics.finalToFirstTokenMs,
          tokenPreview: token.substring(0, 20),
        });
      }
    }
  }

  /**
   * First TTS audio chunk received
   */
  onTTSFirstChunk(audioSize: number) {
    if (!this.timestamps.firstAudio) {
      const now = Date.now();
      this.timestamps.firstAudio = now;

      // Only record latency metrics when responding to a user turn (micStart set).
      // AI-initiated audio (greeting) should not pollute turn latency tracking.
      if (this.timestamps.micStart) {
        // Realtime (speech-to-speech) turns can emit audio before any text/
        // transcript delta, so onLLMFirstToken may never have fired. In that
        // case the audio chunk *is* the model's first output — treat it as the
        // first-token moment so finalToFirstTokenMs still lands (and
        // firstTokenToAudioMs resolves to ~0) instead of leaving both NULL.
        if (!this.timestamps.firstToken) {
          this.timestamps.firstToken = now;
          if (this.timestamps.asrFinal) {
            this.metrics.finalToFirstTokenMs = now - this.timestamps.asrFinal;
          }
          logger.debug('First output was audio (no prior token delta)', {
            sessionId: this.sessionId,
            turn: this.currentTurnIndex,
          });
        }

        this.metrics.firstTokenToAudioMs = this.timestamps.firstAudio - this.timestamps.firstToken;

        logger.info('First TTS audio chunk', {
          sessionId: this.sessionId,
          turn: this.currentTurnIndex,
          latencyMs: this.metrics.firstTokenToAudioMs,
          audioSize,
        });
      }

      this.transitionTo('SPEAKING');
    }
  }

  /**
   * Barge-in detected (user speaks while AI is speaking)
   */
  onBargeIn() {
    if (this.state === 'SPEAKING') {
      const bargeInAt = Date.now();
      this.timestamps.bargeIn = bargeInAt;
      
      if (this.timestamps.firstAudio && this.timestamps.micStart) {
        this.metrics.bargeInReactionMs = this.timestamps.bargeIn - this.timestamps.firstAudio;
      }
      
      this.metrics.hadBargeIn = true;
      globalMetrics.record('barge_in_count', 1);

      logger.info('🚨 Barge-in detected', {
        sessionId: this.sessionId,
        turn: this.currentTurnIndex,
        reactionMs: this.metrics.bargeInReactionMs,
      });

      logger.info('Twilio voice barge-in', {
        event: 'twilio_voice_barge_in',
        sessionId: this.sessionId,
        turn: this.currentTurnIndex,
        state: this.state,
        reactionMs: this.metrics.bargeInReactionMs,
        elapsedSinceMicStartMs:
          this.timestamps.micStart != null ? bargeInAt - this.timestamps.micStart : undefined,
        elapsedSinceFirstAudioMs:
          this.timestamps.firstAudio != null ? bargeInAt - this.timestamps.firstAudio : undefined,
        hadFirstAudio: this.timestamps.firstAudio != null,
        metric: 'barge_in_count',
      });

      this.emit('barge_in', {
        event: 'twilio_voice_barge_in',
        sessionId: this.sessionId,
        turn: this.currentTurnIndex,
        reactionMs: this.metrics.bargeInReactionMs,
        timestamp: bargeInAt,
      });

      // Transition back to LISTENING for new user input
      this.transitionTo('LISTENING');
    } else {
      logger.debug('Barge-in ignored - not in SPEAKING state', {
        sessionId: this.sessionId,
        currentState: this.state,
      });
    }
  }

  /**
   * Turn completed. Finalizes totalTurnMs, records the turn's latencies to the
   * global aggregator, then RESETS internal state for the next turn. Returns the
   * finalized metrics snapshot for THIS turn so callers can persist it — reading
   * getMetrics() after this call would observe the post-reset (empty) metrics.
   */
  onTurnEnd(): TurnMetrics {
    this.timestamps.turnEnd = Date.now();
    
    if (this.timestamps.micStart) {
      this.metrics.totalTurnMs = this.timestamps.turnEnd - this.timestamps.micStart;
    }

    logger.info('✅ Turn completed', {
      sessionId: this.sessionId,
      turn: this.currentTurnIndex,
      metrics: this.metrics,
    });

    // Record metrics to global metrics tracker. Guard on `!= null` (not
    // truthiness) so a legitimate 0ms sample — e.g. firstTokenToAudioMs on a
    // realtime audio-first turn — is still aggregated instead of dropped.
    if (this.metrics.micToPartialMs != null) {
      globalMetrics.record('mic_to_partial', this.metrics.micToPartialMs);
    }
    if (this.metrics.partialToFinalMs != null) {
      globalMetrics.record('partial_to_final', this.metrics.partialToFinalMs);
    }
    if (this.metrics.finalToFirstTokenMs != null) {
      globalMetrics.record('final_to_first_token', this.metrics.finalToFirstTokenMs);
    }
    if (this.metrics.firstTokenToAudioMs != null) {
      globalMetrics.record('first_token_to_audio', this.metrics.firstTokenToAudioMs);
    }
    if (this.metrics.bargeInReactionMs != null) {
      globalMetrics.record('barge_in_reaction', this.metrics.bargeInReactionMs);
    }
    if (this.metrics.totalTurnMs != null) {
      globalMetrics.record('total_turn', this.metrics.totalTurnMs);
    }

    this.emit('turn_complete', {
      sessionId: this.sessionId,
      turn: this.currentTurnIndex,
      metrics: this.metrics,
      timestamp: Date.now(),
    });

    // Snapshot the finalized metrics for THIS turn before the reset below clears
    // them — this is what callers persist to turn_metrics.
    const finalizedMetrics = { ...this.metrics };

    // Reset for next turn
    this.currentTurnIndex++;
    this.metrics = { hadBargeIn: false };
    this.timestamps = {};
    this.transitionTo('IDLE');

    return finalizedMetrics;
  }

  /**
   * Cancel current turn (error or interruption)
   */
  cancelTurn() {
    logger.info('Turn cancelled', {
      sessionId: this.sessionId,
      turn: this.currentTurnIndex,
      state: this.state,
    });

    this.emit('turn_cancelled', {
      sessionId: this.sessionId,
      turn: this.currentTurnIndex,
      timestamp: Date.now(),
    });

    // Reset state
    this.currentTurnIndex++;
    this.metrics = { hadBargeIn: false };
    this.timestamps = {};
    this.transitionTo('IDLE');
  }

  /**
   * Get current timestamps (for debugging)
   */
  getTimestamps(): TurnTimestamps {
    return { ...this.timestamps };
  }

  /**
   * Check if turn is active
   */
  isActive(): boolean {
    return this.state !== 'IDLE';
  }
}
