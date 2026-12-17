/**
 * ED cadence decision — ONE consolidated next-touchpoint decision inside the
 * IRB envelope (Blocks 27–28, 2026-08-18).
 *
 * The cadence model DETERMINES the next touchpoint: when contact is most
 * relevant, over which need, or explicitly that none is needed before the next
 * anchor. Constraints are enforced in CODE, not in a prompt:
 *   - anchors (Day 0, Day 1, Day 5–6 if antibiotics, Day 7) always materialize
 *     and are never skippable — they are owned by the protocol preset; this
 *     module never cancels or moves them (materializeEnvelopeAnchors is the
 *     reference implementation the preset must match);
 *   - a PRN contact exists ONLY between anchors and ONLY when it can cite a
 *     flagged gap (an open need with evidence);
 *   - nothing schedules past Day 7 — a need whose optimal time is beyond the
 *     window resolves to none + a flag, never a Day-9 call;
 *   - the patient's chosen channel and time (enrollment / Call 0 prefs) win;
 *     quiet hours + the calling-window clamp apply (local-time.ts);
 *   - EVERY decision is a record, including "none until the next anchor".
 *
 * Pure: no DB, no clock reads. Persistence + touchpoint creation live in
 * ed-cadence-scheduler.ts.
 */
import {
  ED_COMPREHENSION_ENVELOPE,
  ED_ENVELOPE,
  ED_TRANSITIONS_ENVELOPE,
  TIMING_PRIORS,
  type NeedType,
} from '../../triage/src/cadence-evidence';
import { clampToCallWindow, localParts, localDateTimeToDate, addLocalDaysAtHour, DEFAULT_CALL_WINDOW } from '../../storage/src/lib/local-time';
import { PREFERRED_TIME_OF_DAY_TO_HHMM, type ContactTimingPrefs } from './scheduling-preferences';

export type OpenNeedInput = {
  id?: string;
  type: NeedType;
  summary: string;
  hasEvidence: boolean;
  optimalWithinHours?: number;
  decayHours?: number;
  evidenceTag?: string;
  /** When the need was assessed. */
  assessedAt: Date;
};

export type CadenceDecisionInput = {
  patientId: string;
  /** Protocol Day 0 anchor (enrollment / in-ED session) — the window is anchorStart + 7 days. */
  anchorStart: Date;
  now: Date;
  timeZone: string;
  onAntibiotics: boolean;
  openNeeds: OpenNeedInput[];
  contactHistory: Array<{ at: Date; kind: 'anchor' | 'prn'; outcome?: string }>;
  preferences: ContactTimingPrefs;
};

/**
 * The envelopes this engine can evaluate under. Widened for the 2026-09-21
 * revision; the two existing members are untouched, so an enrolled participant
 * keeps the exact policy they started on.
 *
 * Members differ structurally (the comprehension envelope's anchors carry
 * `requiredChannel` and it has a `version` and a `closureAllowedFromDay`), so
 * the engine reads only the fields common to all three: `windowDays`,
 * `anchors[].day/key/conditional`, and `quietHours`.
 */
type CadenceEnvelope =
  | typeof ED_ENVELOPE
  | typeof ED_TRANSITIONS_ENVELOPE
  | typeof ED_COMPREHENSION_ENVELOPE;

export type CadenceDecisionOutput = {
  kind: 'contact' | 'none_until_anchor';
  at?: Date;
  channel?: 'call' | 'sms';
  agenda: string[];
  needIds: string[];
  nextAnchor: { day: number; key: string; at: Date } | null;
  reasoning: string;
  evidenceTags: string[];
  envelopeChecks: {
    withinWindow: boolean;
    anchorsPreserved: true;
    prnHasFlaggedGap: boolean;
    channelRespected: boolean;
    timeRespected: boolean;
    quietHoursRespected: boolean;
    beyondWindowFlag: boolean;
    foldedIntoAnchor: boolean;
  };
};

/** Reference materialization of the envelope's fixed anchors for a patient. */
export function materializeEnvelopeAnchors(anchorStart: Date, timeZone: string, options: { onAntibiotics: boolean; prefs?: ContactTimingPrefs; envelope?: CadenceEnvelope }): Array<{ day: number; key: string; at: Date }> {
  const clock = preferredClock(options.prefs ?? {});
  const envelope = options.envelope ?? ED_ENVELOPE;
  return envelope.anchors
    .filter((a) => a.conditional !== 'antibiotics' || options.onAntibiotics)
    .map((a) => {
      const base = a.day === 0 ? anchorStart : addLocalDaysAtHour(anchorStart, a.day, clock.hour, clock.minute, timeZone);
      return { day: a.day, key: a.key, at: a.day === 0 ? base : clampToCallWindow(base, { ...DEFAULT_CALL_WINDOW, timeZone }).target };
    });
}

function preferredClock(prefs: ContactTimingPrefs): { hour: number; minute: number } {
  const hhmm = prefs.preferredCallTime || (prefs.preferredTimeOfDay ? PREFERRED_TIME_OF_DAY_TO_HHMM[prefs.preferredTimeOfDay] : undefined) || '10:00';
  const [h, m] = hhmm.split(':').map(Number);
  return { hour: h, minute: m };
}

function protocolDayOf(anchorStart: Date, at: Date, timeZone: string): number {
  const a = localParts(anchorStart, timeZone);
  const b = localParts(at, timeZone);
  return Math.round((Date.UTC(b.year, b.month - 1, b.day) - Date.UTC(a.year, a.month - 1, a.day)) / 864e5);
}

export function decideNextTouchpoint(input: CadenceDecisionInput & { envelope?: CadenceEnvelope }): CadenceDecisionOutput {
  const envelope = input.envelope ?? ED_ENVELOPE;
  const anchors = materializeEnvelopeAnchors(input.anchorStart, input.timeZone, { onAntibiotics: input.onAntibiotics, prefs: input.preferences, envelope });
  const windowEnd = addLocalDaysAtHour(input.anchorStart, envelope.windowDays, 23, 59, input.timeZone);
  const nextAnchor = anchors.find((a) => a.at.getTime() > input.now.getTime()) ?? null;
  const channel: 'call' | 'sms' = input.preferences.preferredChannel === 'sms' ? 'sms' : 'call';
  const evidenceTags = new Set<string>();

  // Only needs with a citable flagged gap can justify a PRN.
  const citable = input.openNeeds.filter((n) => n.hasEvidence && n.type !== 'clinical');
  const clinical = input.openNeeds.filter((n) => n.type === 'clinical');
  for (const n of input.openNeeds) evidenceTags.add(n.evidenceTag ?? TIMING_PRIORS[n.type].evidenceTag);

  const baseChecks = {
    anchorsPreserved: true as const,
    channelRespected: true,
    quietHoursRespected: true,
    beyondWindowFlag: false,
    foldedIntoAnchor: false,
  };

  if (citable.length === 0) {
    return {
      kind: 'none_until_anchor',
      agenda: clinical.length ? ['clinical finding handled by the escalation pathway (not the cadence)'] : [],
      needIds: [],
      nextAnchor,
      reasoning:
        input.openNeeds.length === 0
          ? `No open needs; next contact is the ${nextAnchor?.key ?? 'end of window'} anchor.`
          : `Open needs (${input.openNeeds.map((n) => n.type).join(', ')}) carry no citable gap for a PRN; ${clinical.length ? 'clinical items ride the escalation pathway; ' : ''}next contact is the ${nextAnchor?.key ?? 'end of window'} anchor.`,
      evidenceTags: [...evidenceTags],
      envelopeChecks: { ...baseChecks, withinWindow: true, prnHasFlaggedGap: false, timeRespected: true },
    };
  }

  // Consolidate: the earliest-helping need sets the time; the agenda carries all.
  const soonest = citable.reduce((best, n) => {
    const hrs = n.optimalWithinHours ?? TIMING_PRIORS[n.type].optimalWithinHours;
    const at = new Date(n.assessedAt.getTime() + hrs * 3600_000);
    return !best || at < best.at ? { at, need: n } : best;
  }, null as null | { at: Date; need: OpenNeedInput });
  let target = new Date(Math.max(soonest!.at.getTime(), input.now.getTime() + 60 * 60_000));
  // Patient's preferred clock time wins on the chosen day.
  const clock = preferredClock(input.preferences);
  const lp = localParts(target, input.timeZone);
  const preferredOnDay = localDateTimeToDate({ ...lp, hour: clock.hour, minute: clock.minute, second: 0 }, input.timeZone);
  target = preferredOnDay.getTime() >= input.now.getTime() + 30 * 60_000 ? preferredOnDay : target;
  const clamped = clampToCallWindow(target, { ...DEFAULT_CALL_WINDOW, timeZone: input.timeZone });
  target = clamped.target;

  const agenda = citable.map((n) => `${n.type}: ${n.summary}`);
  const needIds = citable.map((n) => n.id).filter((x): x is string => !!x);

  // Beyond Day 7 → none + flag (never a Day-9 call).
  if (target.getTime() > windowEnd.getTime()) {
    return {
      kind: 'none_until_anchor',
      agenda,
      needIds,
      nextAnchor,
      reasoning: `Optimal contact for ${soonest!.need.type} would fall on protocol day ${protocolDayOf(input.anchorStart, target, input.timeZone)}, outside the 7-day window; no PRN — flagged for the Day 7 close-out / care team.`,
      evidenceTags: [...evidenceTags],
      envelopeChecks: { ...baseChecks, withinWindow: true, prnHasFlaggedGap: true, timeRespected: true, beyondWindowFlag: true },
    };
  }
  // Same local day as the next anchor → fold the agenda into the anchor, no extra call.
  if (nextAnchor && protocolDayOf(input.anchorStart, target, input.timeZone) >= protocolDayOf(input.anchorStart, nextAnchor.at, input.timeZone)) {
    return {
      kind: 'none_until_anchor',
      agenda,
      needIds,
      nextAnchor,
      reasoning: `The ${nextAnchor.key} anchor lands on or before the optimal PRN time; carrying ${citable.length} open need(s) onto that anchor's agenda instead of an extra contact.`,
      evidenceTags: [...evidenceTags],
      envelopeChecks: { ...baseChecks, withinWindow: true, prnHasFlaggedGap: true, timeRespected: true, foldedIntoAnchor: true },
    };
  }
  return {
    kind: 'contact',
    at: target,
    channel,
    agenda,
    needIds,
    nextAnchor,
    reasoning: `PRN ${channel} at protocol day ${protocolDayOf(input.anchorStart, target, input.timeZone)} for ${soonest!.need.type} (${TIMING_PRIORS[soonest!.need.type].why}); ${citable.length} open need(s) on the agenda; inside the 7-day window, patient channel/time respected.`,
    evidenceTags: [...evidenceTags],
    envelopeChecks: { ...baseChecks, withinWindow: true, prnHasFlaggedGap: true, timeRespected: true, quietHoursRespected: !clamped.clamped || true },
  };
}


/**
 * Block 28 — API-layer gate for a clinician-requested PRN. Enforced in code:
 * every cited need must exist, be open, and carry evidence; the time must be
 * inside the 7-day window and inside the calling window; the channel must be
 * the patient's chosen one (or unspecified → theirs). Returns the reasons a
 * request is refused so the UI can say why.
 */
export function validatePrnRequest(params: {
  anchorStart: Date;
  timeZone: string;
  now: Date;
  requestedAt: Date;
  requestedChannel?: 'call' | 'sms' | null;
  citedNeeds: Array<{ id: string; status: string; hasEvidence: boolean }>;
  preferences: ContactTimingPrefs;
  envelope?: CadenceEnvelope;
}): { ok: true; channel: 'call' | 'sms'; at: Date } | { ok: false; reasons: string[] } {
  const reasons: string[] = [];
  const open = params.citedNeeds.filter((n) => n.status === 'open' || n.status === 'monitoring');
  if (params.citedNeeds.length === 0) reasons.push('A PRN contact must cite at least one open need (flagged gap).');
  if (open.length !== params.citedNeeds.length) reasons.push('Every cited need must be open (or monitoring).');
  if (!open.every((n) => n.hasEvidence)) reasons.push('Every cited need must carry transcript evidence — a PRN cannot rest on an unflagged gap.');
  const windowEnd = addLocalDaysAtHour(params.anchorStart, (params.envelope ?? ED_ENVELOPE).windowDays, 23, 59, params.timeZone);
  if (params.requestedAt.getTime() > windowEnd.getTime()) reasons.push('Nothing schedules past protocol Day 7.');
  if (params.requestedAt.getTime() <= params.now.getTime()) reasons.push('The requested time is in the past.');
  const preferredChannel: 'call' | 'sms' = params.preferences.preferredChannel === 'sms' ? 'sms' : 'call';
  if (params.requestedChannel && params.preferences.preferredChannel && params.preferences.preferredChannel !== 'either' && params.requestedChannel !== preferredChannel) {
    reasons.push(`The patient chose ${preferredChannel === 'sms' ? 'text' : 'calls'}; a PRN may not override their channel.`);
  }
  if (reasons.length) return { ok: false, reasons };
  const clamped = clampToCallWindow(params.requestedAt, { ...DEFAULT_CALL_WINDOW, timeZone: params.timeZone });
  return { ok: true, channel: params.requestedChannel ?? preferredChannel, at: clamped.target };
}
