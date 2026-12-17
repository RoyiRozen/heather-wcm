/**
 * The line tracker: what is on the other end of an office call right now.
 * Pure (time arrives on events, there are no timers), so every rule here is a
 * unit test, and a recorded call can be replayed through it.
 *
 * States: answering → menu | hold | person | voicemail, and back again, until
 * an ending. The bridge feeds it what the line listener heard, tones and
 * pauses from the audio meter, Twilio's machine verdict and ticks; it returns
 * actions for the bridge to carry out.
 *
 * The rule that matters most: Heather's voice model only hears and talks to a
 * PERSON. While unsure, stay quiet and listen; move to person on positive
 * evidence (a live phrase, or a short new line followed by a pause, the way a
 * receptionist waits for a reply); move back when the "person" turns out to be
 * a recording. A machine verdict never overrides a person who has spoken.
 */
import { classifyLine, soundsRecorded, type LineCues } from './cues';
import { findRepeat } from './repeats';
import { parseMenuOptions, type MenuOption } from './menu';

export type LineState = 'answering' | 'menu' | 'hold' | 'person' | 'voicemail' | 'ended';

/** Server-owned endings. 'person' = a person was reached; the conversation reports the rest. */
export type LineResult =
  | 'person'
  | 'left_voicemail'
  | 'voicemail_no_message'
  | 'menu_failed'
  | 'hold_timeout'
  | 'office_closed'
  | 'no_answer'
  | 'busy'
  | 'wrong_number'
  | 'not_in_service'
  | 'fax'
  | 'call_failed'
  | 'limit_reached';

export type ToneKind = 'beep' | 'ringback' | 'busy' | 'sit' | 'fax';

export type LineEvent =
  | { type: 'heard'; atMs: number; text: string; durationMs: number; overMusic?: boolean }
  | { type: 'tone'; atMs: number; kind: ToneKind }
  /** Continuous quiet so far (the meter repeats this while it lasts). */
  | { type: 'quiet'; atMs: number; quietMs: number }
  /** Long unbroken sound with none of speech's pauses (hold music). */
  | { type: 'music'; atMs: number; continuousMs: number }
  | { type: 'amd'; atMs: number; answeredBy: string }
  | { type: 'keys_sent'; atMs: number; keys: string }
  | { type: 'said_word'; atMs: number; word: string }
  | { type: 'hello_said'; atMs: number }
  | { type: 'tick'; atMs: number };

export type LineAction =
  | { type: 'say_hello' }
  | { type: 'open_person'; reason: string }
  | { type: 'close_gate'; to: 'hold' | 'menu' | 'voicemail'; reason: string }
  | {
      type: 'decide_menu';
      options: MenuOption[];
      menuText: string;
      /** Times this menu has been heard (1 = first time). */
      repeats: number;
      /** A short fingerprint of this menu, so the bridge can tell menus apart. */
      menuKey: string;
      extensionPrompt: boolean;
      asksPatientDetails: boolean;
    }
  | { type: 'voicemail_ready'; beep: boolean }
  | { type: 'end'; result: Exclude<LineResult, 'person' | 'left_voicemail'>; reason: string; statedHours?: string };

export interface TrackerLimits {
  answerQuietMs: number;
  menuMs: number;
  holdMs: number;
}

/** A receptionist pauses for a reply; a recording keeps going. */
export const PERSON_PAUSE_MS = 1_500;
/** Quiet after the last menu line that means the menu has finished. */
export const MENU_DONE_QUIET_MS = 2_500;
/** After "Hello?", this much more quiet means nobody is there. */
export const DEAD_LINE_AFTER_HELLO_MS = 6_000;
/** Quiet after a voicemail greeting with no beep before Heather may speak. */
export const VOICEMAIL_NO_BEEP_QUIET_MS = 4_000;
/** Unbroken sound this long while talking with a person = put on hold. */
export const MUSIC_MEANS_HOLD_MS = 4_000;

interface Phase {
  state: LineState;
  since: number;
}

export class LineTracker {
  private state: LineState = 'answering';
  private phase: Phase;
  private readonly startedAt: number;
  private readonly heard: string[] = [];
  private readonly recorded: string[] = [];
  private menuLines: string[] = [];
  private menuDecided = false;
  private readonly menuSeen = new Map<string, number>();
  private currentMenuKey = '';
  private holdStartedAt: number | null = null;
  private candidatePerson: { atMs: number; reason: string } | null = null;
  private helloAt: number | null = null;
  private heardAnything = false;
  private voicemailReady = false;
  private personHoldRequested = false;
  private amd: string | null = null;
  private lastNonPersonState: 'answering' | 'menu' | 'hold' | 'voicemail' = 'answering';
  private readonly msIn: Record<LineState, number> = { answering: 0, menu: 0, hold: 0, person: 0, voicemail: 0, ended: 0 };
  private menuTimeMs = 0;
  private personReached = false;
  private endedFromState: LineState = 'answering';

  constructor(private readonly limits: TrackerLimits, startedAtMs: number) {
    this.startedAt = startedAtMs;
    this.phase = { state: 'answering', since: startedAtMs };
  }

  get current(): LineState {
    return this.state;
  }

  /** Has a person been on the line at any point (a machine verdict can never override that)? */
  get reachedPerson(): boolean {
    return this.personReached;
  }

  get machineVerdict(): string | null {
    return this.amd;
  }

  /** The state the call was in when it ended (or is in now). */
  get endedFrom(): LineState {
    return this.state === 'ended' ? this.endedFromState : this.state;
  }

  /** Time spent in each state so far, in whole seconds. */
  phaseSeconds(nowMs: number): { answering: number; menu: number; hold: number; talk: number; voicemail: number } {
    const ms = { ...this.msIn };
    ms[this.state] += Math.max(0, nowMs - this.phase.since);
    const s = (v: number) => Math.round(v / 1000);
    return { answering: s(ms.answering), menu: s(ms.menu), hold: s(ms.hold), talk: s(ms.person), voicemail: s(ms.voicemail) };
  }

  private moveTo(next: LineState, atMs: number): void {
    if (next === this.state) return;
    this.msIn[this.state] += Math.max(0, atMs - this.phase.since);
    if (this.state === 'menu') this.menuTimeMs += Math.max(0, atMs - this.phase.since);
    if (this.state !== 'person' && this.state !== 'ended') this.lastNonPersonState = this.state;
    this.state = next;
    this.phase = { state: next, since: atMs };
    if (next === 'hold' && this.holdStartedAt === null) this.holdStartedAt = atMs;
    if (next !== 'hold' && next !== 'person') this.holdStartedAt = next === 'menu' ? this.holdStartedAt : null;
    if (next === 'person') {
      this.personReached = true;
      this.holdStartedAt = null;
      this.personHoldRequested = false;
    }
    this.candidatePerson = null;
  }

  private end(result: Exclude<LineResult, 'person' | 'left_voicemail'>, reason: string, atMs: number, statedHours?: string): LineAction[] {
    this.endedFromState = this.state;
    this.moveTo('ended', atMs);
    return [{ type: 'end', result, reason, ...(statedHours ? { statedHours } : {}) }];
  }

  private openPerson(reason: string, atMs: number): LineAction[] {
    this.moveTo('person', atMs);
    return [{ type: 'open_person', reason }];
  }

  private decideMenu(atMs: number): LineAction[] {
    if (this.menuDecided || this.menuLines.length === 0) return [];
    this.menuDecided = true;
    const menuText = this.menuLines.join(' ');
    const cues = classifyLine(menuText);
    const repeats = this.menuSeen.get(this.currentMenuKey) ?? 1;
    void atMs;
    return [
      {
        type: 'decide_menu',
        options: parseMenuOptions(menuText),
        menuText,
        repeats,
        menuKey: this.currentMenuKey,
        extensionPrompt: cues.extensionPrompt,
        asksPatientDetails: cues.asksPatientDetails,
      },
    ];
  }

  private startMenu(text: string): void {
    this.menuLines = [];
    this.menuDecided = false;
    this.currentMenuKey = text.toLowerCase().replace(/[^a-z0-9 ]+/g, '').split(' ').slice(0, 6).join(' ');
    this.menuSeen.set(this.currentMenuKey, (this.menuSeen.get(this.currentMenuKey) ?? 0) + 1);
  }

  observe(event: LineEvent): LineAction[] {
    if (this.state === 'ended') return [];
    switch (event.type) {
      case 'heard':
        return this.onHeard(event.text, event.atMs, event.overMusic === true);
      case 'quiet':
        return this.onQuiet(event.quietMs, event.atMs);
      case 'music':
        return this.onMusic(event.continuousMs, event.atMs);
      case 'tone':
        return this.onTone(event.kind, event.atMs);
      case 'amd':
        return this.onAmd(event.answeredBy, event.atMs);
      case 'keys_sent':
      case 'said_word':
        // A new menu (or hold, or a person) follows; listen to it whole.
        this.menuLines = [];
        this.menuDecided = false;
        return [];
      case 'hello_said':
        this.helloAt = event.atMs;
        return [];
      case 'tick':
        return this.onTick(event.atMs);
    }
  }

  private onHeard(rawText: string, atMs: number, overMusic: boolean): LineAction[] {
    const text = rawText.trim();
    if (!text) return [];
    this.heardAnything = true;
    const cues = classifyLine(text);
    const repeatIdx = findRepeat(text, this.heard);
    const repeatOfRecorded = repeatIdx >= 0 && findRepeat(text, this.recorded) >= 0;
    this.heard.push(text);
    const recordedLike = soundsRecorded(cues) || repeatIdx >= 0;
    if (recordedLike) this.recorded.push(text);

    if (cues.notInService) return this.end('not_in_service', 'not_in_service_message', atMs);
    if (cues.wrongNumber) return this.end('wrong_number', 'wrong_number_said', atMs);

    if (this.state === 'person') return this.whileTalking(text, cues, repeatOfRecorded, atMs);

    const isMenuLine = cues.menu.length > 0 || cues.extensionPrompt || cues.repeatMenu;

    if (cues.voicemail.length > 0 && !isMenuLine) {
      if (cues.voicemailFull) return this.end('voicemail_no_message', 'mailbox_full', atMs);
      this.moveTo('voicemail', atMs);
      return [];
    }
    if (cues.closed && !isMenuLine) {
      return this.end('office_closed', 'closed_message', atMs, cues.statesHours ? text.slice(0, 200) : undefined);
    }

    if (isMenuLine) {
      const startsOver = this.state === 'menu' && this.menuLines.length > 0 && findRepeat(text, this.menuLines) === 0;
      // A new menu instance: a first menu, one after a decision or a key press
      // (lines were cleared), or the same menu starting over.
      if (this.state !== 'menu' || this.menuDecided || startsOver || this.menuLines.length === 0) {
        if (startsOver && !this.menuDecided) {
          // The menu began again before a choice was made: decide on what was heard.
          const actions = this.decideMenu(atMs);
          this.startMenu(text);
          this.menuLines.push(text);
          return actions;
        }
        this.startMenu(text);
      }
      this.moveTo('menu', atMs);
      this.menuLines.push(text);
      if (cues.repeatMenu) return this.decideMenu(atMs);
      return [];
    }

    if (cues.hold.length > 0) {
      this.moveTo('hold', atMs);
      return [];
    }

    // Possible person.
    if (repeatIdx < 0 && cues.liveStrong.length > 0) return this.openPerson(`live:${cues.liveStrong[0]}`, atMs);
    if (repeatIdx < 0 && !soundsRecorded(cues) && !overMusic) {
      const short = cues.wordCount <= 14;
      if (cues.liveWeak.length > 0 || short || this.amd === 'human') {
        this.candidatePerson = { atMs, reason: cues.liveWeak[0] ? `live:${cues.liveWeak[0]}` : 'short_line_then_pause' };
      }
    }
    // A line with no cues while answering, before any menu, is a greeting: keep listening.
    return [];
  }

  private whileTalking(text: string, cues: LineCues, repeatOfRecorded: boolean, atMs: number): LineAction[] {
    // The "person" was a recording after all, or the person transferred us.
    const longRecorded = soundsRecorded(cues) && cues.wordCount >= 10 && cues.liveStrong.length === 0;
    if (repeatOfRecorded || longRecorded) {
      const isMenu = cues.menu.length > 0 || cues.extensionPrompt;
      const to = isMenu ? 'menu' : cues.voicemail.length > 0 ? 'voicemail' : 'hold';
      if (to === 'menu') this.startMenu(text);
      this.moveTo(to, atMs);
      if (to === 'menu') this.menuLines.push(text);
      return [{ type: 'close_gate', to, reason: repeatOfRecorded ? 'repeat_of_recording' : 'recorded_message' }];
    }
    // "Please hold" / "one moment" from the person: hold only once music or a hold message follows.
    if (cues.hold.length > 0 || cues.liveStrong.includes('can_you_hold')) this.personHoldRequested = true;
    return [];
  }

  private onQuiet(quietMs: number, atMs: number): LineAction[] {
    if (this.candidatePerson && quietMs >= PERSON_PAUSE_MS && this.state !== 'person') {
      return this.openPerson(this.candidatePerson.reason, atMs);
    }
    if (this.state === 'answering') {
      if (!this.heardAnything && this.helloAt === null && quietMs >= this.limits.answerQuietMs) return [{ type: 'say_hello' }];
      if (this.helloAt !== null && !this.heardAnything && atMs - this.helloAt >= DEAD_LINE_AFTER_HELLO_MS && quietMs >= DEAD_LINE_AFTER_HELLO_MS) {
        return this.end('no_answer', 'dead_line_after_hello', atMs);
      }
    }
    if (this.state === 'menu' && quietMs >= MENU_DONE_QUIET_MS) return this.decideMenu(atMs);
    if (this.state === 'voicemail' && !this.voicemailReady && quietMs >= VOICEMAIL_NO_BEEP_QUIET_MS) {
      this.voicemailReady = true;
      return [{ type: 'voicemail_ready', beep: false }];
    }
    return [];
  }

  private onMusic(continuousMs: number, atMs: number): LineAction[] {
    if (this.state === 'person') {
      if (continuousMs >= MUSIC_MEANS_HOLD_MS || (this.personHoldRequested && continuousMs >= 1_500)) {
        this.moveTo('hold', atMs);
        return [{ type: 'close_gate', to: 'hold', reason: 'music_after_person' }];
      }
      return [];
    }
    if ((this.state === 'answering' || this.state === 'menu') && continuousMs >= 3_000) {
      this.candidatePerson = null;
      this.moveTo('hold', atMs);
    }
    return [];
  }

  private onTone(kind: ToneKind, atMs: number): LineAction[] {
    if (kind === 'sit') return this.end('not_in_service', 'sit_tone', atMs);
    if (kind === 'fax') return this.end('fax', 'fax_tone', atMs);
    if (this.state === 'person') return [];
    if (kind === 'busy') return this.end('busy', 'busy_tone', atMs);
    if (kind === 'ringback') {
      if (this.state === 'menu') this.moveTo('hold', atMs);
      return [];
    }
    // A beep: the voicemail box is recording now.
    if (this.state === 'voicemail' || this.state === 'answering') {
      this.moveTo('voicemail', atMs);
      if (this.voicemailReady) return [];
      this.voicemailReady = true;
      return [{ type: 'voicemail_ready', beep: true }];
    }
    return [];
  }

  private onAmd(answeredBy: string, atMs: number): LineAction[] {
    this.amd = answeredBy;
    if (this.personReached) return []; // a person spoke: no machine verdict overrides that
    if (answeredBy === 'fax') return this.end('fax', 'amd_fax', atMs);
    if (answeredBy === 'machine_end_beep' && this.state !== 'menu') {
      this.moveTo('voicemail', atMs);
      if (this.voicemailReady) return [];
      this.voicemailReady = true;
      return [{ type: 'voicemail_ready', beep: true }];
    }
    if ((answeredBy === 'machine_end_silence' || answeredBy === 'machine_end_other') && this.state === 'voicemail' && !this.voicemailReady) {
      this.voicemailReady = true;
      return [{ type: 'voicemail_ready', beep: false }];
    }
    return [];
  }

  private onTick(atMs: number): LineAction[] {
    const inMenuNow = this.state === 'menu' ? atMs - this.phase.since : 0;
    if (this.menuTimeMs + inMenuNow > this.limits.menuMs) return this.end('menu_failed', 'menu_time_limit', atMs);
    if (this.holdStartedAt !== null && this.state === 'hold' && atMs - this.holdStartedAt > this.limits.holdMs) {
      return this.end('hold_timeout', 'hold_time_limit', atMs);
    }
    if (this.state === 'voicemail' && !this.voicemailReady && atMs - this.phase.since > 60_000) {
      this.voicemailReady = true;
      return [{ type: 'voicemail_ready', beep: false }];
    }
    void this.startedAt;
    void this.lastNonPersonState;
    return [];
  }
}
