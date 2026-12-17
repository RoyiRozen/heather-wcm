/**
 * One office call's line handling (OFFICE_PHONE_NAV_MODE shadow/on): owns the
 * line listener and the line tracker, turns tracker actions into effects
 * through the bridge (the host), and decides menus, key presses and voicemail
 * with the pure rules in packages/triage/src/office-line/.
 *
 * shadow: everything runs and is logged (callflowEvent office_call.line_*), but
 *         nothing is done: today's call behavior is untouched.
 * on:     the host carries out each action.
 *
 * Logs carry fixed codes, key digits and menu option words (office phone-tree
 * words, not patient details), never transcript text.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import { LineTracker, type LineAction, type LineEvent, type LineResult } from '../../../../../packages/triage/src/office-line/tracker';
import { chooseMenuAction, type OfficeCallGoal } from '../../../../../packages/triage/src/office-line/navigator';
import { checkKeyPress } from '../../../../../packages/triage/src/office-line/keys';
import { decideVoicemail, officeVoicemailMessage } from '../../../../../packages/triage/src/office-line/voicemail';
import { lineOutcome, type OfficeLineDetail } from '../../../../../packages/triage/src/office-line/outcome';
import type { OfficeCallLimits, OfficePhoneNavMode } from '../../../../../packages/triage/src/office-line/settings';
import { LineListener, type LineTranscribe } from './listener';

const logger = createLogger('office-line');

/** Facts about this call the line rules need. None are ever spoken or logged. */
export interface OfficeLineContext {
  goal: OfficeCallGoal;
  /** Extension kept apart from the dialed number. */
  extension: string | null;
  /** Digit strings never to key in (date of birth, phone, record numbers). */
  identifiers: string[];
  attempt: number;
  maxAttempts: number;
  /** The care-team line a voicemail may ask them to call. None = never leave a message. */
  voicemailCallbackNumber: string | null;
  orgName: string | null;
}

export type OfficeLineFinish = { step: 'hangup' } | { step: 'voicemail'; message: string };

export interface OfficeLineHost {
  now(): number;
  /** Let Heather's voice hear the person: replay recent audio, then live audio. */
  openGate(replay: string[]): void;
  /** Stop feeding Heather's voice (back to hold, a menu, or voicemail). */
  closeGate(): void;
  /** Heather says exactly these words (a "Hello?" or one word to a speech menu). */
  speakOnly(words: string): void;
  /** Press keys through Twilio (the stream closes and reconnects). */
  pressKeys(keys: string): void;
  /** End the call this way and record this outcome. */
  finish(how: OfficeLineFinish, outcome: ReturnType<typeof lineOutcome>): void;
  /** Ask Heather to wrap up politely (time or spend limit while talking). */
  wrapUp(reason: string): void;
  /** Add one line to the saved transcript (menus and voicemail labelled; a hold is one line). */
  noteTranscript(line: string): void;
}

/** About 5 s of 20 ms frames, so the person's first words reach Heather. */
const RING_FRAMES = 250;
const REPLAY_FRAMES = 150;
const TICK_MS = 500;

export class OfficeLineSession {
  readonly tracker: LineTracker;
  private readonly listener: LineListener;
  private readonly ring: string[] = [];
  private gateOpen = false;
  private ended = false;
  private pressedSoFar = '';
  private presses = 0;
  private readonly keysLog: OfficeLineDetail['keys'] = [];
  private stuckStep = 0;
  private readonly pressedByMenu = new Map<string, string[]>();
  private wrappedUp = false;
  private tickTimer: NodeJS.Timeout | null = null;
  private holdEnteredAt: number | null = null;

  constructor(
    readonly mode: Exclude<OfficePhoneNavMode, 'off'>,
    private readonly host: OfficeLineHost,
    private readonly ctx: OfficeLineContext,
    private readonly limits: OfficeCallLimits,
    transcribe: LineTranscribe,
    private readonly logFields: Record<string, unknown>
  ) {
    this.tracker = new LineTracker({ answerQuietMs: limits.answerQuietMs, menuMs: limits.menuMs, holdMs: limits.holdMs }, host.now());
    this.listener = new LineListener(
      {
        heard: (text, atMs, durationMs, overMusic) => this.observe({ type: 'heard', atMs, text, durationMs, overMusic }),
        quiet: (quietMs, atMs) => this.observe({ type: 'quiet', atMs, quietMs }),
        music: (continuousMs, atMs) => this.observe({ type: 'music', atMs, continuousMs }),
        tone: (kind, atMs) => this.observe({ type: 'tone', atMs, kind }),
      },
      { transcribe }
    );
  }

  start(): void {
    this.tickTimer = setInterval(() => this.observe({ type: 'tick', atMs: this.host.now() }), TICK_MS);
    this.tickTimer.unref?.();
  }

  stop(): void {
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.tickTimer = null;
    this.listener.close();
  }

  /** Every inbound frame. */
  onMedia(payload: string): void {
    this.ring.push(payload);
    if (this.ring.length > RING_FRAMES) this.ring.shift();
    this.listener.pushFrame(payload, this.host.now());
  }

  /** In 'on' mode, does Heather's voice hear the line right now? */
  isGateOpen(): boolean {
    return this.mode === 'on' && this.gateOpen;
  }

  get isEnded(): boolean {
    return this.ended;
  }

  amd(answeredBy: string): void {
    this.observe({ type: 'amd', atMs: this.host.now(), answeredBy });
  }

  /** Spend or time limit reached. */
  limitReached(reason: 'spend_cap' | 'talk_limit'): void {
    this.log('office_call.line_limit', { reason });
    if (this.mode !== 'on' || this.wrappedUp) return;
    this.wrappedUp = true;
    if (this.gateOpen) this.host.wrapUp(reason);
    else this.finish('limit_reached', reason);
  }

  /** The voice model asked to press keys because a person told it to. */
  pressFromTool(keys: string): 'pressing' | `refused:${string}` {
    if (this.mode !== 'on') return 'refused:not_enabled';
    const outcome = this.press(keys, 'asked by the person on the line');
    return outcome === 'sent' ? 'pressing' : `refused:${outcome}`;
  }

  /** What happened, for the attempt row and the dashboard. */
  summary(): { phaseSeconds: ReturnType<LineTracker['phaseSeconds']>; keys: OfficeLineDetail['keys']; machineVerdict: string | null; reachedPerson: boolean } {
    return {
      phaseSeconds: this.tracker.phaseSeconds(this.host.now()),
      keys: [...this.keysLog],
      machineVerdict: this.tracker.machineVerdict,
      reachedPerson: this.tracker.reachedPerson,
    };
  }

  private log(event: string, fields: Record<string, unknown>): void {
    logger.info('Office call line', { callflowEvent: event, mode: this.mode, state: this.tracker.current, ...this.logFields, ...fields });
  }

  private observe(event: LineEvent): void {
    if (this.ended) return;
    const before = this.tracker.current;
    let actions: LineAction[];
    try {
      actions = this.tracker.observe(event);
    } catch (error) {
      logger.error('Office call line tracker failed', error, this.logFields);
      return;
    }
    this.noteForTranscript(event, before);
    for (const action of actions) this.handle(action);
    if (event.type === 'tick' && this.tracker.current === 'person' && this.tracker.phaseSeconds(event.atMs).talk * 1000 > this.limits.talkMs) {
      this.limitReached('talk_limit');
    }
  }

  /**
   * The saved transcript keeps the conversation readable: menu and voicemail
   * lines are labelled, a hold becomes one "[on hold N s]" line, and what a
   * person says is left to the voice session's own transcription.
   */
  private noteForTranscript(event: LineEvent, before: string): void {
    const now = this.tracker.current;
    if (before !== 'hold' && now === 'hold') this.holdEnteredAt = this.host.now();
    if (before === 'hold' && now !== 'hold' && this.holdEnteredAt !== null) {
      this.host.noteTranscript(`[on hold ${Math.round((this.host.now() - this.holdEnteredAt) / 1000)} s]`);
      this.holdEnteredAt = null;
    }
    if (event.type !== 'heard') return;
    const label = before === 'menu' || now === 'menu' ? 'MENU' : now === 'voicemail' ? 'VOICEMAIL' : before === 'answering' && now === 'answering' ? 'GREETING' : null;
    if (label && now !== 'hold') this.host.noteTranscript(`${label}: ${event.text.trim().slice(0, 300)}`);
  }

  private handle(action: LineAction): void {
    this.log('office_call.line_action', {
      action: action.type,
      ...(action.type === 'decide_menu' ? { options: action.options.map((o) => `${o.key}:${o.label}`).slice(0, 8), repeats: action.repeats } : {}),
      ...(action.type === 'end' ? { result: action.result, reason: action.reason } : {}),
      ...(action.type === 'open_person' || action.type === 'close_gate' ? { reason: action.reason } : {}),
    });
    if (this.mode === 'shadow') {
      if (action.type === 'end') this.ended = true;
      return;
    }
    switch (action.type) {
      case 'say_hello':
        this.host.speakOnly('Hello?');
        this.tracker.observe({ type: 'hello_said', atMs: this.host.now() });
        return;
      case 'open_person':
        this.gateOpen = true;
        this.host.openGate(this.ring.slice(-REPLAY_FRAMES));
        return;
      case 'close_gate':
        this.gateOpen = false;
        this.host.closeGate();
        return;
      case 'decide_menu':
        this.decideMenu(action);
        return;
      case 'voicemail_ready':
        this.voicemail(action.beep);
        return;
      case 'end':
        this.finish(action.result, action.reason, action.statedHours);
        return;
    }
  }

  private decideMenu(action: Extract<LineAction, { type: 'decide_menu' }>): void {
    const decision = chooseMenuAction({
      goal: this.ctx.goal,
      options: action.options,
      menuText: action.menuText,
      extension: this.ctx.extension,
      extensionPrompt: action.extensionPrompt,
      asksPatientDetails: action.asksPatientDetails,
      repeats: action.repeats,
      repeatsBeforeStuck: this.limits.menuRepeatsBeforeStuck,
      stuckStep: this.stuckStep,
      pressedOnThisMenu: this.pressedByMenu.get(action.menuKey) ?? [],
      modelAvailable: false,
    });
    this.log('office_call.menu_decision', {
      decision: decision.action,
      ...(decision.action === 'press' ? { keys: decision.keys, label: decision.label, why: decision.why } : {}),
      ...(decision.action === 'say' ? { word: decision.word, why: decision.why } : {}),
      ...(decision.action === 'give_up' ? { reason: decision.reason } : {}),
    });
    if ((decision.action === 'press' || decision.action === 'say') && decision.why === 'stuck') this.stuckStep += 1;
    if (decision.action === 'press') {
      const pressed = this.pressedByMenu.get(action.menuKey) ?? [];
      pressed.push(decision.keys);
      this.pressedByMenu.set(action.menuKey, pressed);
      const result = this.press(decision.keys, decision.label);
      if (result === 'identifier') this.finish('menu_failed', 'needs_patient_details');
      else if (result !== 'sent') this.finish('menu_failed', `press_refused:${result}`);
      return;
    }
    if (decision.action === 'say') {
      this.host.speakOnly(decision.word);
      this.tracker.observe({ type: 'said_word', atMs: this.host.now(), word: decision.word });
      return;
    }
    if (decision.action === 'give_up') {
      this.finish('menu_failed', decision.reason);
      return;
    }
    // ask_model is not offered (modelAvailable false), so the rules always decide.
  }

  private press(keys: string, label: string): 'sent' | 'bad_characters' | 'too_long' | 'identifier' | 'too_many_presses' {
    const check = checkKeyPress({
      keys,
      pressedSoFar: this.pressedSoFar,
      presses: this.presses,
      maxPresses: this.limits.maxPresses,
      extensionOnFile: this.ctx.extension,
      identifiers: this.ctx.identifiers,
    });
    if (!check.ok) {
      this.log('office_call.keys_refused', { reason: check.reason });
      return check.reason;
    }
    this.pressedSoFar += check.keys;
    this.presses += 1;
    this.keysLog.push({ keys: check.keys, label: label.slice(0, 60) });
    this.host.pressKeys(check.keys);
    this.tracker.observe({ type: 'keys_sent', atMs: this.host.now(), keys: check.keys });
    return 'sent';
  }

  private voicemail(beep: boolean): void {
    const decision = decideVoicemail({
      attempt: this.ctx.attempt,
      maxAttempts: this.ctx.maxAttempts,
      leftRecently: false,
      callbackNumber: this.ctx.voicemailCallbackNumber,
    });
    this.log('office_call.voicemail', { beep, leave: decision.leave, ...(decision.leave ? {} : { reason: decision.reason }) });
    if (decision.leave && this.ctx.voicemailCallbackNumber) {
      const message = officeVoicemailMessage({ orgName: this.ctx.orgName, callbackNumber: this.ctx.voicemailCallbackNumber });
      this.finishWith('left_voicemail', 'voicemail_left', { step: 'voicemail', message });
      return;
    }
    this.finish('voicemail_no_message', decision.leave ? 'no_callback_number' : decision.reason);
  }

  private finish(result: Exclude<LineResult, 'person'>, reason: string, statedHours?: string): void {
    this.finishWith(result, reason, { step: 'hangup' }, statedHours);
  }

  private finishWith(result: Exclude<LineResult, 'person'>, reason: string, how: OfficeLineFinish, statedHours?: string): void {
    if (this.ended) return;
    this.ended = true;
    const outcome = lineOutcome({ result, endedIn: this.tracker.endedFrom, keys: [...this.keysLog], ...(statedHours ? { statedHours } : {}) });
    this.log('office_call.line_end', { result, reason, phaseSeconds: this.tracker.phaseSeconds(this.host.now()) });
    this.host.finish(how, outcome);
  }
}
