/**
 * Structured needs assessment over a transcript + patient context (Block 27).
 *
 * After every ED contact (and at enrollment): for each need,
 *   { type: clinical | comprehension | adherence | social | logistical | behavioral,
 *     status: open | monitoring | resolved,
 *     evidence: transcript turn reference,
 *     timeSensitivity: { when contact helps most, why — one line } }.
 *
 * Deterministic and built on the detectors that already parse transcripts
 * (escalation regex net for clinical, the medication non-adherence patterns for
 * adherence, the SDOH detector for social) plus small comprehension /
 * logistical / behavioral pattern sets. Extend, don't duplicate: no new
 * clinical regexes here.
 */
import { detectAutoSafetyEscalationFromTranscript, detectMedicationNonAdherenceInText } from './escalation-detector';
import { sdohDetector } from '../../models/src/sdoh-detector';
import { TIMING_PRIORS, type NeedType } from './cadence-evidence';

export type TranscriptTurn = { role: 'user' | 'assistant' | 'system' | string; content: string };

export type AssessedNeed = {
  type: NeedType;
  status: 'open' | 'monitoring' | 'resolved';
  summary: string;
  evidence: { turnIndex: number; role: string; quote: string } | null;
  timeSensitivity: { whenHelps: string; why: string; optimalWithinHours: number; decayHours: number; evidenceTag: string };
};

const COMPREHENSION_PATTERNS: RegExp[] = [
  /\b(?:i )?(?:don'?t|do not|didn'?t) (?:really )?(?:understand|get it|follow|know (?:what|how|when|which))\b/i,
  /\bnot sure (?:what|how|when|which|if i)\b/i,
  /\bconfus(?:ed|ing) (?:about|by|on)\b/i,
  /\bwhat (?:does|did) (?:that|this|it) mean\b/i,
  /\bhow (?:many|often|much) (?:am i|should i|do i)\b/i,
];
const LOGISTICAL_PATTERNS: RegExp[] = [
  /\b(?:no|don'?t have a?) (?:ride|car|way to get|transportation)\b/i,
  /\bcan'?t (?:get|make it) (?:to|there)\b/i,
  /\b(?:haven'?t|have not|couldn'?t|could not|didn'?t) (?:book|schedul|made|make)\w*\b[^.?!]{0,30}\b(?:appointment|visit|follow[- ]?up)\b/i,
  /\b(?:pharmacy|clinic) (?:is |was )?(?:closed|too far|out of)\b/i,
  /\bno (?:one|body) to (?:take|drive) me\b/i,
];
const BEHAVIORAL_PATTERNS: RegExp[] = [
  /\b(?:i'?m|i am|feel(?:ing)?) (?:so |really |very )?(?:scared|anxious|worried|nervous|overwhelmed|depressed|hopeless)\b/i,
  /\bcan'?t (?:sleep|stop worrying)\b/i,
  /\bpanic\b/i,
];
const RESOLVED_HINTS: RegExp[] = [/\b(?:picked (?:it|them) up|got (?:it|them)|started (?:it|them|the)|booked|scheduled|all set|sorted)\b/i];

function pickTiming(type: NeedType) {
  const p = TIMING_PRIORS[type];
  return {
    whenHelps: p.optimalWithinHours === 0 ? 'now (escalation pathway)' : `within ${p.optimalWithinHours}h`,
    why: p.why,
    optimalWithinHours: p.optimalWithinHours,
    decayHours: p.decayHours,
    evidenceTag: p.evidenceTag,
  };
}
function quoteOf(text: string): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > 160 ? `${t.slice(0, 157)}...` : t;
}

/** Pure extractor. Patient turns only for evidence; assistant turns never create needs. */
export function assessNeedsFromTranscript(
  turns: TranscriptTurn[],
  context: { edDiagnosis?: string | null; onAntibiotics?: boolean; appointmentStatus?: 'booked' | 'needs_booking' | 'barrier' | null } = {}
): AssessedNeed[] {
  const needs: AssessedNeed[] = [];
  const seen = new Set<string>();
  const add = (n: AssessedNeed) => {
    const key = `${n.type}:${n.summary}`;
    if (seen.has(key)) return;
    seen.add(key);
    needs.push(n);
  };

  turns.forEach((turn, turnIndex) => {
    if (turn.role !== 'user' || !turn.content?.trim()) return;
    const text = turn.content;
    const evidence = { turnIndex, role: turn.role, quote: quoteOf(text) };

    const clinical = detectAutoSafetyEscalationFromTranscript(text);
    if (clinical) add({ type: 'clinical', status: 'open', summary: `Clinical finding: ${clinical.matchedSignals?.join(', ') || clinical.promptType}`, evidence, timeSensitivity: pickTiming('clinical') });

    const missed = detectMedicationNonAdherenceInText(text, { extraNouns: ['antibiotics?', 'inhalers?', 'blood thinners?'] });
    if (missed) {
      const negatedResolution = /\b(?:never|didn'?t|did not|haven'?t|have not|couldn'?t|could not|not yet)\b[^.?!]{0,24}\b(?:picked|got|gotten|started|booked|scheduled|sorted)\b/i.test(text);
      const resolved = !negatedResolution && RESOLVED_HINTS.some((re) => re.test(text));
      add({ type: 'adherence', status: resolved ? 'monitoring' : 'open', summary: `Medication not taken / not started: "${quoteOf(missed)}"`, evidence, timeSensitivity: pickTiming('adherence') });
    }
    if (COMPREHENSION_PATTERNS.some((re) => re.test(text))) add({ type: 'comprehension', status: 'open', summary: 'Patient unsure about instructions', evidence, timeSensitivity: pickTiming('comprehension') });
    if (LOGISTICAL_PATTERNS.some((re) => re.test(text))) add({ type: 'logistical', status: 'open', summary: 'Logistical barrier (transport / booking / access)', evidence, timeSensitivity: pickTiming('logistical') });
    if (BEHAVIORAL_PATTERNS.some((re) => re.test(text))) add({ type: 'behavioral', status: 'open', summary: 'Anxiety / worry about recovery', evidence, timeSensitivity: pickTiming('behavioral') });
    for (const flag of sdohDetector.detectSDOH(text)) {
      add({ type: 'social', status: 'open', summary: `Social need: ${flag.category}`, evidence, timeSensitivity: pickTiming('social') });
    }
  });

  // Enrollment / context-derived needs (no transcript turn).
  if (context.appointmentStatus === 'needs_booking' || context.appointmentStatus === 'barrier') {
    add({ type: 'logistical', status: 'open', summary: `Follow-up appointment ${context.appointmentStatus === 'barrier' ? 'blocked' : 'not yet booked'}`, evidence: null, timeSensitivity: pickTiming('logistical') });
  }
  return needs;
}
