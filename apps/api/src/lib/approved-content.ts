/**
 * Approved-content education layer (Block 19, 2026-08-18).
 *
 * Sowmya (Aug 14): NYP-approved condition education and video links are the
 * safe "what to expect" layer — "when it comes to personalized answers, that's
 * not where we can safely give support." So: when a what-to-expect question is
 * not answered by the discharge instructions, Heather may draw from THIS folder
 * only, for the ENROLLED condition, prefixed "your care team's standard
 * guidance says…". Everything personalized keeps the defer / escalate path.
 *
 * Content lives in content/approved/<condition>/what-to-expect.md as versioned
 * markdown with a provenance header (source_asset_id, retrieved_at,
 * approved_by, status). Placeholders are marked NOT-FOR-PRODUCTION and the
 * loader REFUSES to serve them outside dev/test — so nothing unapproved can
 * reach a patient by accident, and a missing asset degrades to "defer", never
 * to an invented answer.
 */
import { existsSync, readFileSync } from 'fs';
import { resolve } from 'path';
import { createLogger } from '../../../../packages/common/src/logger';

const logger = createLogger('approved-content');

export type ApprovedCondition = 'chest-pain-negative-workup' | 'infection-oral-antibiotics' | 'abdominal-pain-negative-CT';

/** ED diagnosis key (patients.edDiagnosis) → content folder. */
export const ED_DIAGNOSIS_TO_CONDITION: Record<string, ApprovedCondition> = {
  chest_pain_normal_workup: 'chest-pain-negative-workup',
  infection_antibiotics: 'infection-oral-antibiotics',
  abdominal_pain_normal_workup: 'abdominal-pain-negative-CT',
};

export type ApprovedDoc = {
  condition: ApprovedCondition;
  title: string;
  version: string;
  status: 'APPROVED' | 'NOT-FOR-PRODUCTION' | string;
  sourceAssetId: string | null;
  approvedBy: string | null;
  retrievedAt: string | null;
  /**
   * The language this asset is WRITTEN IN. Parsed from the front matter, which
   * has always carried it -- it was simply never read, so an English document
   * was served to a Spanish-speaking patient. Defaults to 'en' when absent,
   * which matches every asset shipped so far.
   */
  language: string;
  sections: Array<{ heading: string; body: string }>;
};

function contentRoot(): string {
  // Repo root regardless of cwd (tests run from root; runtime may not).
  return resolve(__dirname, '../../../../content/approved');
}

export function isDevModeForApprovedContent(env: NodeJS.ProcessEnv = process.env): boolean {
  const nodeEnv = (env.NODE_ENV || 'development').toLowerCase();
  return nodeEnv !== 'production';
}

/** Parse the front-matter + "## " sections. Tolerant; never throws. */
export function parseApprovedMarkdown(condition: ApprovedCondition, raw: string): ApprovedDoc | null {
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(raw);
  if (!m) return null;
  const meta: Record<string, string> = {};
  for (const line of m[1].split('\n')) {
    const kv = /^([a-z_]+):\s*(.*)$/.exec(line.trim());
    if (kv) meta[kv[1]] = kv[2].trim();
  }
  const bodyNoComments = m[2].replace(/<!--[\s\S]*?-->/g, '');
  const sections: Array<{ heading: string; body: string }> = [];
  for (const part of bodyNoComments.split(/^##\s+/m).slice(1)) {
    const nl = part.indexOf('\n');
    sections.push({ heading: part.slice(0, nl).trim(), body: part.slice(nl + 1).trim() });
  }
  const nul = (v?: string) => (!v || v === 'null' ? null : v);
  return {
    condition,
    title: meta.title ?? condition,
    version: meta.version ?? '0.0.0',
    status: meta.status ?? 'NOT-FOR-PRODUCTION',
    sourceAssetId: nul(meta.source_asset_id),
    approvedBy: nul(meta.approved_by),
    retrievedAt: nul(meta.retrieved_at),
    language: (nul(meta.language) ?? 'en').toLowerCase(),
    sections,
  };
}

/**
 * Load the approved doc for a condition. Returns null (and logs why) when the
 * asset is missing, unparseable, or a NOT-FOR-PRODUCTION placeholder outside
 * dev mode. Callers treat null as "defer".
 */
export function loadApprovedContent(
  condition: ApprovedCondition,
  options: { env?: NodeJS.ProcessEnv; root?: string } = {}
): ApprovedDoc | null {
  const file = resolve(options.root ?? contentRoot(), condition, 'what-to-expect.md');
  if (!existsSync(file)) {
    logger.info('No approved content asset for condition', { condition });
    return null;
  }
  const doc = parseApprovedMarkdown(condition, readFileSync(file, 'utf8'));
  if (!doc) return null;
  const isPlaceholder = doc.status !== 'APPROVED';
  if (isPlaceholder && !isDevModeForApprovedContent(options.env)) {
    logger.warn('Refusing to serve NOT-FOR-PRODUCTION approved-content placeholder outside dev mode', {
      callflowEvent: 'education.approved_content.refused',
      condition,
      status: doc.status,
    });
    return null;
  }
  return doc;
}

/**
 * Personalized questions must DEFER, whatever the folder says. This is the
 * "can I eat my normal dinner" canary: a decision about THIS patient's own
 * food / dose / drug / activity, not general what-to-expect information.
 */
const PERSONALIZED_PATTERNS: RegExp[] = [
  // "can/should I <do a thing>" — a decision about the patient's own conduct.
  // Deliberately NOT bare "should I…", which would swallow "what should I expect".
  /\b(?:can|could|should|may) i (?:eat|drink|have|take|drive|go|do|stop|skip|double|exercise|work|fly|shower|swim|lift|smoke|walk|travel|return|start)\b/i,
  /\b(?:is it (?:ok|okay|safe|fine)|am i (?:allowed|able))\b[^.?!]{0,40}\b(?:i|me|my)\b/i,
  /\b(?:my|our) (?:normal|usual|regular|own)\b/i,
  /\b(?:dinner|breakfast|lunch|meal|eat|drink|alcohol|wine|beer|coffee|caffeine|drive|driving|fly|flight|work|exercise|gym|sex|shower|swim|lift)\b/i,
  /\b(?:dose|doses|double|skip|stop taking|take (?:more|less|extra|two)|how many (?:pills|tablets)|my (?:medication|medicine|pill|prescription|antibiotic|inhaler))\b/i,
  /\b(?:should i (?:go|come) (?:back|in)|do i need to (?:go|come) (?:back|in))\b/i,
];

const WHAT_TO_EXPECT_PATTERNS: RegExp[] = [
  /\b(?:what (?:should|can|do) i expect|what to expect|is (?:this|that|it) normal|how long (?:will|does|should)|when (?:will|should) (?:i|it|this))\b/i,
  /\b(?:normal|typical|common|usual)\b[^.?!]{0,30}\b(?:after|following|with)\b/i,
  /\b(?:why (?:do|am|is)|what (?:does|did) (?:that|this|the (?:test|scan|ct|x-?ray)) mean)\b/i,
];

export function classifyEducationQuestion(question: string): 'what_to_expect' | 'personalized' | 'other' {
  const q = question.trim();
  if (!q) return 'other';
  if (PERSONALIZED_PATTERNS.some((re) => re.test(q))) return 'personalized';
  if (WHAT_TO_EXPECT_PATTERNS.some((re) => re.test(q))) return 'what_to_expect';
  return 'other';
}

/** Pick the section(s) most relevant to the question; falls back to the expectations section. */
function selectSections(doc: ApprovedDoc, question: string): Array<{ heading: string; body: string }> {
  const q = question.toLowerCase();
  const wants = (h: string) => doc.sections.filter((s) => s.heading.toLowerCase().includes(h));
  if (/\b(?:when|warning|worse|worry|worried|help|call|911|emergency|danger)\b/.test(q)) return wants('when to get help');
  if (/\b(?:what happened|test|scan|result|found|mean)\b/.test(q)) return [...wants('what happened'), ...wants('what to expect')];
  if (/\b(?:care|do at home|everyday|day to day)\b/.test(q)) return wants('everyday care');
  return wants('what to expect').length ? wants('what to expect') : doc.sections.slice(0, 1);
}

export type ApprovedAnswer =
  | { kind: 'approved'; condition: ApprovedCondition; version: string; text: string }
  | {
      kind: 'defer';
      reason:
        | 'personalized'
        | 'not_what_to_expect'
        | 'no_content'
        | 'no_condition'
        /** Approved content exists, but not in the language this patient speaks. */
        | 'unsupported_language'
        /** General guidance and this patient's own instructions disagree. */
        | 'conflicts_with_discharge';
    };

/**
 * Does the general guidance contradict THIS patient's own discharge
 * instructions in a way that matters clinically?
 *
 * General education must never override an individual plan, and when the two
 * disagree the safe move is to surface the conflict and defer -- not to pick
 * one silently. We detect the cases we can state honestly: a different number
 * attached to the same quantity (days, doses, amounts), and a direct
 * do/do-not inversion on the same action.
 *
 * This is deliberately conservative. It is a tripwire that sends a genuinely
 * ambiguous question to the care team, not a reasoner. A missed conflict
 * degrades to today's behavior; a false positive costs one deferral.
 */
export function detectDischargeConflict(
  approvedText: string,
  dischargeInstructions: string | null | undefined
): { conflict: boolean; detail?: string } {
  if (!dischargeInstructions || !dischargeInstructions.trim()) return { conflict: false };
  const general = approvedText.toLowerCase();
  const personal = dischargeInstructions.toLowerCase();

  // Same unit, different number -> a conflict a patient could act on.
  const UNIT_PATTERNS: Array<{ re: RegExp; label: string }> = [
    { re: /(\d+)\s*(?:to\s*\d+\s*)?days?\b/g, label: 'number of days' },
    { re: /(\d+)\s*weeks?\b/g, label: 'number of weeks' },
    { re: /(\d+)\s*(?:times|x)\s*(?:a|per)\s*day\b/g, label: 'doses per day' },
    { re: /(\d+)\s*hours?\b/g, label: 'number of hours' },
  ];
  for (const { re, label } of UNIT_PATTERNS) {
    const g = [...general.matchAll(re)].map((m) => m[1]);
    const p = [...personal.matchAll(re)].map((m) => m[1]);
    if (g.length && p.length && !g.some((value) => p.includes(value))) {
      return {
        conflict: true,
        detail: `The standard guidance and the discharge instructions give a different ${label} (${g.join('/')} vs ${p.join('/')}).`,
      };
    }
  }

  // Direct inversion on the same action.
  const ACTIONS = ['drive', 'lift', 'shower', 'work', 'exercise', 'drink alcohol', 'bathe'];
  for (const action of ACTIONS) {
    const generalForbids = new RegExp(`(?:do not|don't|avoid|no)\\s+(?:\\w+\\s+){0,2}${action}`).test(general);
    const personalForbids = new RegExp(`(?:do not|don't|avoid|no)\\s+(?:\\w+\\s+){0,2}${action}`).test(personal);
    const generalMentions = general.includes(action);
    const personalMentions = personal.includes(action);
    if (generalMentions && personalMentions && generalForbids !== personalForbids) {
      return {
        conflict: true,
        detail: `The standard guidance and the discharge instructions disagree about whether to ${action}.`,
      };
    }
  }
  return { conflict: false };
}

/**
 * The one entry point the education tool calls on ED calls. Returns either an
 * approved, prefixed answer for the ENROLLED condition or a defer decision —
 * never free text from anywhere else.
 */
export function answerFromApprovedContent(params: {
  edDiagnosis?: string | null;
  question: string;
  env?: NodeJS.ProcessEnv;
  root?: string;
  /**
   * The language the patient is being spoken to in. When supplied and the
   * asset is written in another language, we DEFER rather than read English
   * prose to a Spanish speaker -- which is what happened before this gate
   * existed, because the front matter's `language` was never read.
   * Omitted keeps the previous behavior, so existing callers are unchanged.
   */
  patientLanguage?: string | null;
  /**
   * This patient's own discharge instructions. When supplied, a clinically
   * relevant disagreement between the general guidance and their individual
   * plan defers instead of silently choosing one.
   */
  dischargeInstructions?: string | null;
}): ApprovedAnswer {
  const condition = params.edDiagnosis ? ED_DIAGNOSIS_TO_CONDITION[params.edDiagnosis] : undefined;
  if (!condition) return { kind: 'defer', reason: 'no_condition' };
  const kind = classifyEducationQuestion(params.question);
  if (kind === 'personalized') return { kind: 'defer', reason: 'personalized' };
  if (kind === 'other') return { kind: 'defer', reason: 'not_what_to_expect' };
  const doc = loadApprovedContent(condition, { env: params.env, root: params.root });
  if (!doc) return { kind: 'defer', reason: 'no_content' };

  // Fail closed on language. There is no approved Spanish asset today, so a
  // Spanish-speaking patient defers to their care team rather than hearing
  // English text or a machine translation of clinical guidance.
  const wanted = params.patientLanguage?.trim().toLowerCase();
  if (wanted && wanted !== doc.language) {
    logger.info('Approved content withheld: no asset in the patient language', {
      callflowEvent: 'education.approved_content.language_mismatch',
      condition,
      patientLanguage: wanted,
      assetLanguage: doc.language,
    });
    return { kind: 'defer', reason: 'unsupported_language' };
  }

  const sections = selectSections(doc, params.question);
  const body = sections.map((s) => s.body).join(' ');

  const conflict = detectDischargeConflict(body, params.dischargeInstructions);
  if (conflict.conflict) {
    logger.info('Approved content withheld: conflicts with the discharge instructions', {
      callflowEvent: 'education.approved_content.conflict',
      condition,
      detail: conflict.detail,
    });
    return { kind: 'defer', reason: 'conflicts_with_discharge' };
  }

  return {
    kind: 'approved',
    condition,
    version: doc.version,
    text: `Your care team's standard guidance says: ${body}`,
  };
}
