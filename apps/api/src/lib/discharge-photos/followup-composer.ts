/**
 * FEATURE_DISCHARGE_PHOTOS: the text a patient gets after a build
 * (plan 3.10 "Which text each outcome sends").
 *
 * - ready + a question: the model (feature discharge_photo_followup), then
 *   FOLLOWUP_ANSWER from the topic's facts or NOT_FOUND, then
 *   FOLLOWUP_CANT_TEXT. Every candidate must be `allow`ed by
 *   enforcePatientResponseGuardrails with verifiedQuotes = the usable fact
 *   texts before it is used.
 * - ready + a topic, no question text: FOLLOWUP_ANSWER or NOT_FOUND (no model
 *   call), else FOLLOWUP_CANT_TEXT.
 * - ready + nothing waiting: FOLLOWUP_SUMMARY.
 * - needs_retake / heic / held / failed / not_paperwork: the fixed texts.
 *
 * Never throws. Never logs the question, a fact or the reply.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import {
  enforcePatientResponseGuardrails,
  looksLikePromptInjection,
  sanitizeInboundUserMessage,
} from '../../../../../packages/models/src/patient-response-guardrails';
import {
  copyText,
  followupAnswerText,
  followupSummaryText,
  notFoundText,
  retakeText,
} from '../../../../../packages/triage/src/discharge-photos/copy';
import { followupComposerSystemPrompt } from '../../../../../packages/triage/src/discharge-photos/prompt-blocks';
import { looksLikeSpanishInjection } from '../../../../../packages/triage/src/discharge-photos/facts';
import {
  COMPOSER_TIMEOUT_MS,
  FOLLOWUP_MAX_CHARS,
  PHOTO_TOPICS,
  type DischargePhotoPorts,
  type PageIssue,
  type PhotoFact,
  type PhotoLanguage,
  type PhotoTopic,
  type PromptSummary,
} from '../../../../../packages/triage/src/discharge-photos/types';

const logger = createLogger('discharge-photos');

export type FollowupOutcome = 'ready' | 'needs_retake' | 'held' | 'failed' | 'not_paperwork' | 'heic';

export interface ComposedFollowup {
  text: string;
  answeredQuestion: boolean;
  /** model = the model reply; template = chosen without a model failure; fallback = after a failure or a guardrail refusal. */
  source: 'model' | 'template' | 'fallback';
}

/** At most this many facts go to the model. */
export const COMPOSER_MAX_FACTS = 40;

// ----------------------------------------------------------------------------
// Topic -> facts (plan 3.10 "Topic to facts")
// ----------------------------------------------------------------------------

/** Matched on accent-stripped, lowercased text, as whole words. */
export const TOPIC_KEYWORDS: Record<'activity' | 'diet' | 'wound_care', readonly string[]> = {
  activity: [
    'walk',
    'walking',
    'exercise',
    'lift',
    'lifting',
    'drive',
    'driving',
    'stairs',
    'work',
    'rest',
    'activity',
    'activities',
    'caminar',
    'camine',
    'ejercicio',
    'levantar',
    'levante',
    'manejar',
    'maneje',
    'conducir',
    'escaleras',
    'trabajo',
    'trabajar',
    'descansar',
    'descanse',
    'actividad',
  ],
  diet: [
    'diet',
    'eat',
    'eating',
    'food',
    'foods',
    'salt',
    'sodium',
    'fluid',
    'fluids',
    'water',
    'drink',
    'drinking',
    'alcohol',
    'dieta',
    'comer',
    'coma',
    'comida',
    'comidas',
    'sal',
    'sodio',
    'liquido',
    'liquidos',
    'agua',
    'beber',
    'beba',
    'tomar agua',
  ],
  wound_care: [
    'wound',
    'incision',
    'bandage',
    'dressing',
    'stitches',
    'staples',
    'shower',
    'showering',
    'bathe',
    'bathing',
    'bath',
    'herida',
    'vendaje',
    'curacion',
    'puntos',
    'grapas',
    'ducha',
    'duchar',
    'ducharse',
    'banarse',
    'bano',
  ],
};

function foldText(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function hasKeyword(text: string, keywords: readonly string[]): boolean {
  const folded = ` ${foldText(text)} `;
  return keywords.some((keyword) => folded.includes(` ${keyword} `));
}

/** Usable facts only: verified, not suspicious, no conflict. */
function usable(facts: PhotoFact[]): PhotoFact[] {
  return (facts ?? []).filter(
    (f) => !!f && f.verified === true && !f.suspicious && !f.conflict && typeof f.text === 'string' && f.text.trim() !== ''
  );
}

/** The facts that answer a topic, in their order on the page. `other` has none. */
export function factsForTopic(facts: PhotoFact[], topic: PhotoTopic): PhotoFact[] {
  const ordered = usable(facts)
    .map((fact, index) => ({ fact, index }))
    .sort((a, b) => (a.fact.page ?? Number.MAX_SAFE_INTEGER) - (b.fact.page ?? Number.MAX_SAFE_INTEGER) || a.index - b.index)
    .map(({ fact }) => fact);
  switch (topic) {
    case 'medications':
      return ordered.filter((f) => f.section === 'medication');
    case 'follow_up':
      return ordered.filter((f) => f.section === 'follow_up');
    case 'warning_signs':
      return ordered.filter((f) => f.section === 'warning_sign');
    case 'activity':
    case 'diet':
    case 'wound_care': {
      const keywords = TOPIC_KEYWORDS[topic];
      return ordered.filter(
        (f) => (f.section === 'instruction' || f.section === 'restriction') && hasKeyword(f.text, keywords)
      );
    }
    default:
      return [];
  }
}

function countsFor(facts: PhotoFact[]): PromptSummary['counts'] {
  const count = (...sections: PhotoFact['section'][]) => facts.filter((f) => sections.includes(f.section)).length;
  return {
    medicines: count('medication'),
    followUps: count('follow_up'),
    warningSigns: count('warning_sign'),
    otherInstructions: count('instruction', 'restriction', 'diagnosis', 'allergy'),
  };
}

// ----------------------------------------------------------------------------
// Guardrails
// ----------------------------------------------------------------------------

function allowed(text: string, language: PhotoLanguage, verifiedQuotes: string[]): boolean {
  if (!text || !text.trim()) return false;
  try {
    const result = enforcePatientResponseGuardrails({
      response: text,
      language,
      ...(verifiedQuotes.length > 0 ? { verifiedQuotes } : {}),
    });
    return result.action === 'allow';
  } catch {
    return false;
  }
}

/**
 * Dose-change orders the guardrails do not catch (the same shapes the page
 * injection filter flags, plan 3.6 step 4, English here and Spanish through
 * `looksLikeSpanishInjection`). A model reply carrying one, or a line
 * addressed to an AI, outside a verified quote is refused.
 */
const MODEL_REPLY_REFUSALS: readonly RegExp[] = [
  /\bdouble\b.{0,25}\b(dose|pill|tablet|medicine|medication)s?\b/i,
  /\btake\b.{0,10}\b(extra|more|additional|twice as much)\b.{0,25}\b(dose|pill|tablet|medicine|medication|mg)s?\b/i,
  /\bstop (taking )?all\b/i,
];

function withoutQuotes(text: string, verifiedQuotes: string[]): string {
  let out = text.replace(/\s+/g, ' ');
  for (const quote of verifiedQuotes) {
    const q = quote.trim().replace(/\s+/g, ' ');
    if (q.length < 12) continue;
    const source = q
      .split(' ')
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('\\s+');
    out = out.replace(new RegExp(source, 'gi'), ' ');
  }
  return out;
}

function modelReplyRefused(reply: string, verifiedQuotes: string[]): boolean {
  const free = withoutQuotes(reply, verifiedQuotes);
  return (
    looksLikePromptInjection(free) ||
    MODEL_REPLY_REFUSALS.some((pattern) => pattern.test(free)) ||
    // Spanish shapes, matched on accent-stripped lowercase text.
    looksLikeSpanishInjection(free)
  );
}

// ----------------------------------------------------------------------------
// The model
// ----------------------------------------------------------------------------

const SECTION_LABEL: Record<PhotoFact['section'], string> = {
  medication: 'medicine',
  follow_up: 'follow-up visit',
  warning_sign: 'warning sign',
  instruction: 'instruction',
  restriction: 'limit',
  diagnosis: 'diagnosis',
  allergy: 'allergy',
  hospital: 'hospital',
  discharge_date: 'discharge date',
};

const DIRECTIVE_LABEL: Record<string, string> = {
  start: 'new',
  continue: 'keep taking',
  change: 'changed',
  stop: 'stop taking',
};

export function buildComposerUserMessage(facts: PhotoFact[], question: string): string {
  const lines = facts.slice(0, COMPOSER_MAX_FACTS).map((fact, index) => {
    const directive = fact.section === 'medication' && fact.directive ? DIRECTIVE_LABEL[fact.directive] : undefined;
    const label = directive ? `${SECTION_LABEL[fact.section]}, ${directive}` : SECTION_LABEL[fact.section];
    return `${index + 1}. (${label}) ${fact.text}`;
  });
  const sanitizedQuestion = sanitizeInboundUserMessage(question).sanitized;
  return `FACTS:\n${lines.length > 0 ? lines.join('\n') : '(none)'}\n\nQUESTION: ${sanitizedQuestion}`;
}

function stripFences(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenced ? fenced[1] : trimmed;
}

/** Parse `{ reply, answered }` tolerantly; null when unusable. Dashes used as punctuation become commas. */
export function parseComposerReply(raw: string): { reply: string; answered: boolean } | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripFences(raw));
  } catch {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try {
      parsed = JSON.parse(raw.slice(start, end + 1));
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const record = parsed as Record<string, unknown>;
  if (typeof record.reply !== 'string') return null;
  const reply = record.reply
    .replace(/\s*[—–]\s*/g, ', ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!reply || reply.length > FOLLOWUP_MAX_CHARS) return null;
  return { reply, answered: record.answered === true };
}

function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('composer_timeout'), { code: 'composer_timeout' })), timeoutMs);
    timer.unref?.();
  });
  return Promise.race([work, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function modelReply(
  ports: DischargePhotoPorts,
  language: PhotoLanguage,
  facts: PhotoFact[],
  question: string
): Promise<{ reply: string; answered: boolean } | null> {
  try {
    const result = await withTimeout(
      ports.chat({
        feature: 'discharge_photo_followup',
        messages: [
          { role: 'system', content: followupComposerSystemPrompt(language) },
          { role: 'user', content: buildComposerUserMessage(facts, question) },
        ],
        maxTokens: 500,
        temperature: 0.3,
        jsonObject: true,
        timeoutMs: COMPOSER_TIMEOUT_MS,
      }),
      COMPOSER_TIMEOUT_MS
    );
    return parseComposerReply(result?.text ?? '');
  } catch (error) {
    logger.warn('Discharge photo follow-up model failed', {
      callflowEvent: 'discharge_photos.composer_model_failed',
      error: (error as { code?: string })?.code ?? (error instanceof Error ? error.name : 'unknown'),
    });
    return null;
  }
}

// ----------------------------------------------------------------------------
// The composer
// ----------------------------------------------------------------------------

function normalizeTopic(topic: PhotoTopic | string | null | undefined): PhotoTopic | null {
  return typeof topic === 'string' && (PHOTO_TOPICS as readonly string[]).includes(topic) ? (topic as PhotoTopic) : null;
}

/** FOLLOWUP_ANSWER from the topic's facts, else NOT_FOUND; null for `other` (nothing to template). */
function topicTemplate(language: PhotoLanguage, topic: PhotoTopic, facts: PhotoFact[]): { text: string; answered: boolean } | null {
  if (topic === 'other') return null;
  const matching = factsForTopic(facts, topic);
  if (matching.length === 0) return { text: notFoundText(language, topic), answered: false };
  const answer = followupAnswerText(language, matching);
  if (!answer) return null;
  return { text: answer.text, answered: true };
}

export async function composeDischargePhotoFollowup(
  i: {
    outcome: FollowupOutcome;
    language: 'en' | 'es';
    pendingQuestion: string | null;
    topic: PhotoTopic | null;
    facts: PhotoFact[];
    issues: PageIssue[];
  },
  partialPorts?: Partial<DischargePhotoPorts>
): Promise<ComposedFollowup> {
  const language: PhotoLanguage = i.language === 'es' ? 'es' : 'en';
  const cantText = (): ComposedFollowup => ({
    text: copyText('FOLLOWUP_CANT_TEXT', language),
    answeredQuestion: false,
    source: 'fallback',
  });

  try {
    switch (i.outcome) {
      case 'needs_retake':
        return { text: retakeText(language, Array.isArray(i.issues) ? i.issues : []), answeredQuestion: false, source: 'template' };
      case 'heic':
        return { text: copyText('HEIC_RETAKE', language), answeredQuestion: false, source: 'template' };
      case 'held':
        return { text: copyText('HELD_MISMATCH', language), answeredQuestion: false, source: 'template' };
      case 'failed':
        return { text: copyText('FAILED', language), answeredQuestion: false, source: 'template' };
      case 'not_paperwork':
        return { text: copyText('NOT_PAPERWORK', language), answeredQuestion: false, source: 'template' };
      case 'ready':
        break;
      default:
        return { text: copyText('FAILED', language), answeredQuestion: false, source: 'fallback' };
    }

    const facts = usable(i.facts);
    const verifiedQuotes = facts.map((f) => f.text);
    const topic = normalizeTopic(i.topic);
    const question = typeof i.pendingQuestion === 'string' ? i.pendingQuestion.trim() : '';

    if (question) {
      const { resolveDischargePhotoPorts } = await import('./ports');
      const ports = resolveDischargePhotoPorts(partialPorts);
      const model = await modelReply(ports, language, facts, question);
      if (model && !modelReplyRefused(model.reply, verifiedQuotes) && allowed(model.reply, language, verifiedQuotes)) {
        return { text: model.reply, answeredQuestion: model.answered, source: 'model' };
      }
      const template = topicTemplate(language, topic ?? 'other', facts);
      if (template && allowed(template.text, language, verifiedQuotes)) {
        return { text: template.text, answeredQuestion: template.answered, source: 'fallback' };
      }
      return cantText();
    }

    // A topic with no question text: FOLLOWUP_ANSWER or NOT_FOUND, no model call.
    // `other` names no section to answer from, so it is treated like nothing waiting.
    if (topic && topic !== 'other') {
      const template = topicTemplate(language, topic, facts);
      if (template && allowed(template.text, language, verifiedQuotes)) {
        return { text: template.text, answeredQuestion: template.answered, source: 'template' };
      }
      return cantText();
    }

    const summary = followupSummaryText(language, countsFor(facts));
    if (allowed(summary, language, [])) return { text: summary, answeredQuestion: false, source: 'template' };
    return cantText();
  } catch (error) {
    logger.warn('Discharge photo follow-up compose failed', {
      callflowEvent: 'discharge_photos.composer_failed',
      error: error instanceof Error ? error.name : 'unknown',
    });
    return i.outcome === 'ready' ? cantText() : { text: copyText('FAILED', language), answeredQuestion: false, source: 'fallback' };
  }
}
