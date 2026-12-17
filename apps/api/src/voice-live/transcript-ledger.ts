/**
 * Fragment ledger and turn grouper for the live engine (Wave 2.5).
 *
 * GPT-Live streams TRANSCRIPT FRAGMENTS with timings, from both speakers, which
 * can overlap. The rest of the system expects `transcripts.messages` to be a
 * flat `{role, content, timestamp}` array with stable indexes. This module is
 * the bridge, and it is pure: no I/O, no database, no clock beyond what the
 * caller passes in, so it is fully testable.
 *
 * Why a grouper is needed at all: the Realtime engine's `startUserTurn`
 * discards any in-flight assistant draft, which is safe only because that
 * protocol never delivers both speakers at once. Under full duplex that would
 * corrupt the log every time a patient talks over Heather — and patients
 * interrupt constantly. So fragments are never dropped because the other
 * speaker spoke; they are grouped by time.
 *
 * Grouping rules (from the plan's §4.5):
 *  - A turn is a run of one speaker's fragments where each gap is
 *    <= VOICE_LIVE_TURN_GAP_MS (700).
 *  - A fragment from the OTHER speaker of at least
 *    VOICE_LIVE_MIN_INTERJECTION_MS (600) inside that gap splits the turn.
 *    Shorter OVERLAPPING fragments are backchannels ("mm-hm") and do NOT
 *    split — treating them as turn boundaries is what makes an agent talk over
 *    a patient. A short fragment that starts AFTER the open speaker stopped is
 *    not a backchannel: it is a quick answer ("Yes.", "Bye.") and starts a turn.
 *  - Close on: the other speaker running >= 600ms, or
 *    VOICE_LIVE_TURN_CLOSE_SILENCE_MS (1200) of wall time with no fragment, or
 *    a delegation being created, or session end.
 *  - Order by startMs; ties go to the user (matches today's ordering when the
 *    patient interrupts).
 */

import { EventEmitter } from 'events';

import { isLikelyPhantomTranscript } from '../asr/phantom-transcript';
import { isLowInformationTranscript } from './transcript-filters';

export type LedgerSpeaker = 'user' | 'assistant';

export interface LedgerFragment {
  speaker: LedgerSpeaker;
  text: string;
  startMs: number;
  endMs: number;
  receivedAt: number;
}

export interface LedgerTurn {
  speaker: LedgerSpeaker;
  text: string;
  startMs: number;
  endMs: number;
  fragmentCount: number;
  /** True when the filters rejected it: kept in the ledger, never emitted onward. */
  dropped: boolean;
  dropReason?: 'phantom' | 'low_information' | 'empty';
}

export interface LedgerToolCall {
  name: string;
  callId: string;
  argumentsJson: string;
  atMs: number;
  delegationId?: string;
  reportedTranscript?: string;
  result?: unknown;
  resultAtMs?: number;
  durationMs?: number;
  timedOut?: boolean;
}

export interface TranscriptLedgerOptions {
  /** Max gap inside one speaker's run before the turn closes. */
  turnGapMs?: number;
  /** Wall-clock silence after which an open turn closes. */
  turnCloseSilenceMs?: number;
  /** Minimum other-speaker run that splits a turn (below this = backchannel). */
  minInterjectionMs?: number;
  /** Patient display name, for the phantom guard. Set only AFTER identity. */
  patientName?: string | null;
}

/**
 * How far past the open turn's last fragment a short other-speaker fragment may
 * start and still count as overlapping it. Transcripts arrive quantized to
 * ~200 ms, so a backchannel said over the tail of a word can start just after
 * the last fragment's end.
 */
const BACKCHANNEL_OVERLAP_SLACK_MS = 300;

function envInt(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Emits:
 *   turn_closed ({ speaker, text, startMs, endMs, fragmentCount, dropped })
 */
export class TranscriptLedger extends EventEmitter {
  private readonly fragments: LedgerFragment[] = [];
  private readonly closedTurns: LedgerTurn[] = [];
  private readonly toolCalls: LedgerToolCall[] = [];

  /** Fragments of the turn currently being accumulated, if any. */
  private openFragments: LedgerFragment[] = [];
  private openSpeaker: LedgerSpeaker | null = null;

  private readonly turnGapMs: number;
  private readonly turnCloseSilenceMs: number;
  private readonly minInterjectionMs: number;
  private patientName: string | null;

  constructor(options: TranscriptLedgerOptions = {}) {
    super();
    this.turnGapMs = options.turnGapMs ?? envInt('VOICE_LIVE_TURN_GAP_MS', 700);
    this.turnCloseSilenceMs =
      options.turnCloseSilenceMs ?? envInt('VOICE_LIVE_TURN_CLOSE_SILENCE_MS', 1200);
    this.minInterjectionMs =
      options.minInterjectionMs ?? envInt('VOICE_LIVE_MIN_INTERJECTION_MS', 600);
    this.patientName = options.patientName ?? null;
  }

  /**
   * The phantom guard only gets the patient's name AFTER identity verification:
   * during the gate the caller is ASKED to say their name, and dropping that
   * answer would lock them out of their own call.
   */
  setPatientName(name: string | null): void {
    this.patientName = name;
  }

  /** Append one transcript fragment. Never drops, never resets the other speaker. */
  addFragment(
    speaker: LedgerSpeaker,
    text: string,
    startMs: number,
    endMs: number,
    receivedAt: number = Date.now()
  ): void {
    const fragment: LedgerFragment = {
      speaker,
      text,
      startMs,
      endMs: Math.max(endMs, startMs),
      receivedAt,
    };
    this.fragments.push(fragment);

    if (this.openSpeaker === null) {
      this.openSpeaker = speaker;
      this.openFragments = [fragment];
      return;
    }

    if (speaker === this.openSpeaker) {
      const previous = this.openFragments[this.openFragments.length - 1];
      const gap = fragment.startMs - previous.endMs;
      if (gap > this.turnGapMs) {
        this.closeOpenTurn();
        this.openSpeaker = speaker;
        this.openFragments = [fragment];
        return;
      }
      this.openFragments.push(fragment);
      return;
    }

    // The other speaker. A short OVERLAP is a backchannel and must NOT split
    // the turn; a sustained run means the floor actually changed hands. A short
    // fragment that begins after the open speaker stopped is a real answer —
    // treating it as a backchannel lost every quick "Yes." and "Bye." (verified
    // against gpt-live-1: a one-word answer arrives as ONE ~200 ms fragment,
    // usually before the silence tick has closed Heather's question).
    const duration = fragment.endMs - fragment.startMs;
    const lastOpen = this.openFragments[this.openFragments.length - 1];
    const overlapsOpenTurn = fragment.startMs < lastOpen.endMs + BACKCHANNEL_OVERLAP_SLACK_MS;
    if (duration < this.minInterjectionMs && overlapsOpenTurn) {
      // Recorded in `fragments` (so the true timing survives) but it neither
      // closes the open turn nor starts one of its own.
      return;
    }

    this.closeOpenTurn();
    this.openSpeaker = speaker;
    this.openFragments = [fragment];
  }

  /**
   * A delegation forces the open USER turn closed: whatever the backend is
   * about to act on must be a stable, complete `reportedTranscript`.
   */
  onDelegationCreated(_offsetMs?: number): void {
    if (this.openSpeaker === 'user') {
      this.closeOpenTurn();
    }
  }

  /** Close an open turn after `turnCloseSilenceMs` of wall time with no fragment. */
  tick(now: number = Date.now()): void {
    if (this.openSpeaker === null || this.openFragments.length === 0) return;
    const last = this.openFragments[this.openFragments.length - 1];
    if (now - last.receivedAt >= this.turnCloseSilenceMs) {
      this.closeOpenTurn();
    }
  }

  /** Flush anything still open (call end). */
  onSessionEnd(): void {
    this.closeOpenTurn();
  }

  private closeOpenTurn(): void {
    if (this.openSpeaker === null || this.openFragments.length === 0) {
      this.openSpeaker = null;
      this.openFragments = [];
      return;
    }

    const speaker = this.openSpeaker;
    const parts = this.openFragments;
    // Fragment deltas are pieces of one utterance, not separate words; join on
    // a single space and collapse, so "one eighty" + "-one" reads correctly.
    const text = parts
      .map((f) => f.text)
      .join(' ')
      .replace(/\s+/g, ' ')
      .replace(/\s+([,.!?;:])/g, '$1')
      .trim();

    const turn: LedgerTurn = {
      speaker,
      text,
      startMs: parts[0].startMs,
      endMs: parts[parts.length - 1].endMs,
      fragmentCount: parts.length,
      dropped: false,
    };

    if (!text) {
      turn.dropped = true;
      turn.dropReason = 'empty';
    } else if (speaker === 'user') {
      // Filters apply to PATIENT turns only: Heather's own words are never
      // "phantom", and her short acknowledgements are real speech.
      const lastAssistant = this.lastTurnText('assistant');
      if (isLikelyPhantomTranscript(text, {
        lastAssistantText: lastAssistant,
        patientName: this.patientName,
      })) {
        turn.dropped = true;
        turn.dropReason = 'phantom';
      } else if (isLowInformationTranscript(text)) {
        turn.dropped = true;
        turn.dropReason = 'low_information';
      }
    }

    this.closedTurns.push(turn);
    this.openSpeaker = null;
    this.openFragments = [];
    this.emit('turn_closed', turn);
  }

  private lastTurnText(speaker: LedgerSpeaker): string | undefined {
    for (let i = this.closedTurns.length - 1; i >= 0; i--) {
      if (this.closedTurns[i].speaker === speaker && !this.closedTurns[i].dropped) {
        return this.closedTurns[i].text;
      }
    }
    return undefined;
  }

  /**
   * The patient transcript the backend is acting on, as of a delegation offset:
   * the last CLOSED user turn ending at or before that offset, else whatever is
   * currently open. Tool handlers use this for `reportedTranscript`, which is
   * what grounds an escalation in something the patient actually said.
   */
  reportedTranscriptFor(offsetMs?: number): string | undefined {
    const candidates = this.closedTurns.filter(
      (t) => t.speaker === 'user' && !t.dropped && (offsetMs === undefined || t.endMs <= offsetMs)
    );
    if (candidates.length > 0) {
      return candidates[candidates.length - 1].text;
    }
    if (this.openSpeaker === 'user' && this.openFragments.length > 0) {
      return this.openFragments
        .map((f) => f.text)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
    }
    return undefined;
  }

  /** Every patient turn that survived the filters. */
  livePatientTurns(): LedgerTurn[] {
    return this.closedTurns.filter((t) => t.speaker === 'user' && !t.dropped);
  }

  /** All closed turns, including dropped ones (diagnostics). */
  allTurns(): LedgerTurn[] {
    return [...this.closedTurns];
  }

  /** Raw fragments, for `transcripts.fragments` — the only place true timing survives. */
  allFragments(): LedgerFragment[] {
    return [...this.fragments];
  }

  addToolCall(call: LedgerToolCall): void {
    this.toolCalls.push(call);
  }

  completeToolCall(
    callId: string,
    result: unknown,
    options: { resultAtMs?: number; timedOut?: boolean } = {}
  ): void {
    const call = this.toolCalls.find((c) => c.callId === callId && c.resultAtMs === undefined);
    if (!call) return;
    call.result = result;
    call.resultAtMs = options.resultAtMs ?? Date.now();
    call.durationMs = call.resultAtMs - call.atMs;
    call.timedOut = options.timedOut ?? false;
  }

  allToolCalls(): LedgerToolCall[] {
    return [...this.toolCalls];
  }

  /**
   * The canonical `transcripts.messages` array: surviving turns ordered by
   * startMs, ties to the user. Tool calls are deliberately NOT mixed in — the
   * status summary and the safety audit do not filter by role and would read
   * them as speech.
   */
  toMessages(): Array<{ role: LedgerSpeaker; content: string; timestamp: number }> {
    return this.closedTurns
      .filter((t) => !t.dropped && t.text)
      .slice()
      .sort((a, b) => {
        if (a.startMs !== b.startMs) return a.startMs - b.startMs;
        if (a.speaker === b.speaker) return 0;
        return a.speaker === 'user' ? -1 : 1;
      })
      .map((t) => ({ role: t.speaker, content: t.text, timestamp: t.startMs }));
  }
}
