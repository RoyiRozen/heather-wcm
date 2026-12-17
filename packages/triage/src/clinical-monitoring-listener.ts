import { createLogger } from '../../common/src/logger';
import { clausesWithOffsets, isRecitationClause, mentionsEmergencyServices, otherClauseAsserts } from './symptom-check/text';
import {
  CLINICAL_REVIEW_CRITERIA,
  type ClinicalReviewCriterion,
  type ClinicalReviewSeverity,
} from './clinical-review-rubric';

const logger = createLogger('clinical-monitoring-listener');

export const CLINICAL_MONITORING_LISTENER_VERSION = 'clinical-monitoring-v1';

export interface ClinicalMonitoringInputMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
}

export interface ClinicalMonitoringMatch {
  criterionId: string;
  promptType: string;
  name: string;
  severity: ClinicalReviewSeverity;
  category: ClinicalReviewCriterion['category'];
  criteria: string;
  reviewIntent: string;
  matchedKeywords: string[];
  evidence: string[];
  sources: ClinicalReviewCriterion['sources'];
  autoEscalate: boolean;
}

export interface ClinicalMonitoringMessageFinding {
  messageIndex: number;
  role: ClinicalMonitoringInputMessage['role'];
  contentPreview: string;
  matches: ClinicalMonitoringMatch[];
}

export interface ClinicalMonitoringEvaluation {
  listenerVersion: string;
  highestSeverity: ClinicalReviewSeverity | null;
  matchCount: number;
  matches: ClinicalMonitoringMatch[];
  messageFindings: ClinicalMonitoringMessageFinding[];
}

export interface ClinicalEscalationCandidate {
  promptType: string;
  level: ClinicalReviewSeverity;
  reason: string;
  patientMessage: string;
  criterionId: string;
}

const severityRank: Record<ClinicalReviewSeverity, number> = {
  emergency: 3,
  urgent: 2,
  moderate: 1,
};

function splitTranscriptIntoEvidence(text: string): string[] {
  return text
    .split(/[\n.!?;]+|\bbut\b/gi)
    .map((segment) => segment.trim())
    .filter(Boolean);
}

function dedupeStrings(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function globalPattern(pattern: RegExp): RegExp {
  return new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
}

/**
 * A denial or a hypothetical anywhere before the hit in its own clause ("no",
 * "not", "never", "haven't", "without", "denies", "don't", "if", ...): the
 * chest check's NOT_AFFIRMED_BEFORE cue words, without its three-word window,
 * because a list can be longer ("No shortness of breath or chest pain").
 */
const DENIAL_CUE =
  /\b(?:no|not|never|none|without|denies?|deny|don'?t|do not|didn'?t|did not|haven'?t|have not|hasn'?t|has not|isn'?t|is not|wasn'?t|was not|aren'?t|are not|nor|neither|if|in case|should|unless)\b/i;

/**
 * A clause that starts its own statement ("I fainted this morning", "my
 * ankles are swollen", "the swelling is worse"): a denial in the clause before
 * it does not carry over. Any other clause is the next item of the same list
 * ("No chest pain, shortness of breath, or fainting") and stays denied.
 */
const NEW_STATEMENT =
  /^\s*(?:(?:and|so|then|now|also|but|although|though|except)\s+)?(?:i|i'm|im|i've|ive|i'd|i'll|my|me|it|it's|its|he|she|we|they|there|this|that|the|today|yesterday|tonight|last|earlier|lately|recently)\b/i;

/** The comma clauses of an evidence segment, with offsets. */
function commaClauses(segment: string): Array<{ start: number; text: string }> {
  const out: Array<{ start: number; text: string }> = [];
  let start = 0;
  for (const m of segment.matchAll(/,/g)) {
    const at = m.index ?? 0;
    out.push({ start, text: segment.slice(start, at) });
    start = at + 1;
  }
  out.push({ start, text: segment.slice(start) });
  return out;
}

/**
 * The per-clause rescue (symptom check Wave 3.0(b), program decision W0-4;
 * R2 P0-1 fix): an affirmed symptom pages even when the same message denies
 * another one ("no chest pain but I passed out", "no fever, I fainted this
 * morning"; origin's message-wide denial silenced the first). A hit counts as
 * affirmed only when it is not covered by the criterion's denial patterns, has
 * no denial cue before it in its own clause ("and no fainting", ", not dizzy",
 * ". Never fainted", "haven't passed out"), and is not the next item of a list
 * a clause before it denied. It can only ADD a page to origin's rule
 * (detectCriterionMatches ORs the two), and only where it is clear.
 */
function segmentHasAffirmedPositive(
  segment: string,
  positives: readonly RegExp[],
  negatives: readonly RegExp[]
): boolean {
  const negatedSpans: Array<{ start: number; end: number }> = [];
  for (const negative of negatives) {
    for (const match of segment.matchAll(globalPattern(negative))) {
      const start = match.index ?? 0;
      negatedSpans.push({ start, end: start + match[0].length });
    }
  }
  const hits: Array<{ start: number; end: number }> = [];
  for (const positive of positives) {
    for (const match of segment.matchAll(globalPattern(positive))) {
      const start = match.index ?? 0;
      hits.push({ start, end: start + match[0].length });
    }
  }
  if (!hits.length) return false;
  const covered = (hit: { start: number; end: number }) =>
    negatedSpans.some((span) => hit.start < span.end && hit.end > span.start);
  let carriedDenial = false;
  for (const clause of commaClauses(segment)) {
    const startsStatement = NEW_STATEMENT.test(clause.text);
    const inherited = carriedDenial && !startsStatement;
    const clauseEnd = clause.start + clause.text.length;
    for (const hit of hits) {
      if (hit.start < clause.start || hit.start >= clauseEnd || covered(hit)) continue;
      if (inherited) continue;
      if (DENIAL_CUE.test(segment.slice(clause.start, hit.start))) continue;
      return true;
    }
    carriedDenial = DENIAL_CUE.test(clause.text) ? true : startsStatement ? false : carriedDenial;
  }
  return false;
}

/** Origin's rule (main 195f439), unchanged: a denial anywhere in the message silences the criterion. */
function originEvidence(
  criterion: ClinicalReviewCriterion,
  negatives: readonly RegExp[],
  normalized: string,
  segments: readonly string[]
): string[] {
  if (negatives.some((pattern) => pattern.test(normalized))) return [];
  return segments.filter((segment) => criterion.positivePatterns.some((pattern) => pattern.test(segment)));
}

function detectCriterionMatches(
  criterion: ClinicalReviewCriterion,
  transcript: string
): ClinicalMonitoringMatch | null {
  const normalized = transcript.trim();
  if (!normalized) {
    return null;
  }

  const negatives = [...(criterion.negativePatterns ?? []), ...rubricFalsePageFixNegatives(criterion.id)];
  const evidenceSegments = splitTranscriptIntoEvidence(normalized);
  // Never fewer pages than origin: origin's message-wide rule, OR the per-clause rescue.
  const matchingEvidence = dedupeStrings([
    ...originEvidence(criterion, negatives, normalized, evidenceSegments),
    ...evidenceSegments.filter((segment) => segmentHasAffirmedPositive(segment, criterion.positivePatterns, negatives)),
  ]);

  if (matchingEvidence.length === 0) {
    return null;
  }

  const lowerText = normalized.toLowerCase();
  const matchedKeywords = dedupeStrings(
    criterion.keywords.filter((keyword) => lowerText.includes(keyword.toLowerCase()))
  );

  return {
    criterionId: criterion.id,
    promptType: criterion.promptType,
    name: criterion.name,
    severity: criterion.severity,
    category: criterion.category,
    criteria: criterion.criteria,
    reviewIntent: criterion.reviewIntent,
    matchedKeywords,
    evidence: dedupeStrings(matchingEvidence).slice(0, 3),
    sources: criterion.sources,
    autoEscalate: criterion.autoEscalate,
  };
}

/**
 * Wave 3.0 fixes that REMOVE pages (program decision W0-4): they ship behind
 * RUBRIC_FALSE_PAGE_FIXES, default OFF, until Royi and Brock say yes. Each fix
 * adds its denials for one criterion here (one commit each).
 */
export function isRubricFalsePageFixEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return ['1', 'true', 'yes', 'on'].includes((env.RUBRIC_FALSE_PAGE_FIXES ?? '').trim().toLowerCase());
}

const RUBRIC_FALSE_PAGE_FIX_NEGATIVES: Readonly<Record<string, readonly RegExp[]>> = {
  // (c1) hypoperfusion-signs had no denial: "I'm not confused" and "I'm confused
  // about my meds" paged as emergencies. "Confused about where I am" still pages.
  'hypoperfusion-signs': [
    /\b(?:no|not|never|without|denies?|isn'?t|wasn'?t|am not|i'?m not|not at all)\s+(?:\w+\s+){0,2}?confus(?:ed|ion)\b/i,
    /\bconfus(?:ed|ion)\s+(?:about|over|with|by)\s+(?:\w+\s+){0,3}?(?:meds?|medications?|medicines?|pills?|instructions?|schedule|appointments?|bills?|paperwork|forms?|insurance|dose|doses|doctor'?s? orders)\b/i,
  ],
  // (c2) "fell asleep" / "fell behind" are not falls.
  'hypotension-fall-risk': [/\bfell\s+(?:back\s+)?(?:asleep|behind|apart|through|in love|silent|ill|sick)\b/i],
  // (c3) "faint" as an adjective ("a faint ache") is not fainting; "feel faint",
  // "fainted" and "a faint feeling" still are.
  'chest-pain-syncope': [/\bfaint\s+(?:ache|aching|pain|smell|odou?r|sound|taste|twinge|line|rash|mark|bruise)\b/i],
};

function rubricFalsePageFixNegatives(criterionId: string): readonly RegExp[] {
  return isRubricFalsePageFixEnabled() ? RUBRIC_FALSE_PAGE_FIX_NEGATIVES[criterionId] ?? [] : [];
}

function sortMatches(matches: ClinicalMonitoringMatch[]): ClinicalMonitoringMatch[] {
  return [...matches].sort((left, right) => {
    const severityDelta = severityRank[right.severity] - severityRank[left.severity];
    if (severityDelta !== 0) {
      return severityDelta;
    }
    return left.name.localeCompare(right.name);
  });
}

const ALL_POSITIVE_PATTERNS: readonly RegExp[] = CLINICAL_REVIEW_CRITERIA.flatMap((criterion) => criterion.positivePatterns);

/**
 * (a) The teach-back recitation guard on the text path (the phone path's Aug 18
 * guard, one rule: packages/triage/src/symptom-check/text.ts). A clause that
 * recites the taught 911 criteria ("I'd call 911 if I had chest pain") is
 * blanked before matching, unless another clause asserts a live symptom. Only
 * with RUBRIC_FALSE_PAGE_FIXES on: it removes pages today's listener makes.
 */
function withoutRecitations(transcript: string): string {
  if (!isRubricFalsePageFixEnabled()) return transcript;
  const anchored = mentionsEmergencyServices(transcript);
  if (!anchored) return transcript;
  const clauses = clausesWithOffsets(transcript);
  const texts = clauses.map((c) => c.text);
  let out = transcript;
  for (const clause of clauses) {
    if (isRecitationClause(clause.text, anchored, ALL_POSITIVE_PATTERNS) && !otherClauseAsserts(texts, clause.text)) {
      out = out.slice(0, clause.start) + ' '.repeat(clause.end - clause.start) + out.slice(clause.end);
    }
  }
  return out;
}

export class ClinicalMonitoringListener {
  evaluateTranscript(transcript: string): ClinicalMonitoringMatch[] {
    const readable = withoutRecitations(transcript);
    const matches = CLINICAL_REVIEW_CRITERIA
      .map((criterion) => detectCriterionMatches(criterion, readable))
      .filter((match): match is ClinicalMonitoringMatch => Boolean(match));

    return sortMatches(matches);
  }

  evaluateMessages(messages: ClinicalMonitoringInputMessage[]): ClinicalMonitoringEvaluation {
    const messageFindings: ClinicalMonitoringMessageFinding[] = [];
    const aggregateMatches = new Map<string, ClinicalMonitoringMatch>();

    messages.forEach((message, index) => {
      if (message.role !== 'user') {
        return;
      }

      const matches = this.evaluateTranscript(message.content);
      if (matches.length === 0) {
        return;
      }

      messageFindings.push({
        messageIndex: index,
        role: message.role,
        contentPreview: message.content.slice(0, 180),
        matches,
      });

      for (const match of matches) {
        const existing = aggregateMatches.get(match.criterionId);
        if (!existing || severityRank[match.severity] > severityRank[existing.severity]) {
          aggregateMatches.set(match.criterionId, match);
        }
      }
    });

    const matches = sortMatches(Array.from(aggregateMatches.values()));
    const highestSeverity = matches.length > 0 ? matches[0].severity : null;

    logger.debug('Clinical monitoring listener evaluated transcript', {
      listenerVersion: CLINICAL_MONITORING_LISTENER_VERSION,
      messageCount: messages.length,
      matchedCriteria: matches.map((match) => match.criterionId),
      highestSeverity,
    });

    return {
      listenerVersion: CLINICAL_MONITORING_LISTENER_VERSION,
      highestSeverity,
      matchCount: matches.length,
      matches,
      messageFindings,
    };
  }

  selectEscalationCandidate(transcript: string): ClinicalEscalationCandidate | null {
    const matches = this.evaluateTranscript(transcript).filter((match) => match.autoEscalate);
    if (matches.length === 0) {
      return null;
    }

    const topMatch = matches[0];
    const level =
      topMatch.criterionId === 'infection-signs' &&
      /\b(?:high fever|103|confus(?:ed|ion)|can't stay awake|unable to stay awake)\b/i.test(transcript)
        ? 'emergency'
        : topMatch.severity;

    return {
      promptType: topMatch.promptType,
      level,
      reason: `${topMatch.name} detected`,
      patientMessage: transcript.trim(),
      criterionId: topMatch.criterionId,
    };
  }
}

export const clinicalMonitoringListener = new ClinicalMonitoringListener();

