/**
 * The `check_symptom` tool (sibling 5.5, Wave 4.1): its schema and what its
 * result tells the model. Pure.
 *
 * Offered only when the pathway is active for the conversation, on non-ED
 * lanes (ED lanes run the chest check inside assess_ed_symptom), and appended
 * per conversation: never part of getPatientFacingAITools(), so every pinned
 * tool list stays byte-identical with the flag off.
 *
 * Arguments: `family`, `patientWords` (their own words, verbatim), and
 * `answers` (the per-family fields, enums and minutes, filled only from what
 * the patient said). The runner drops a value that counts only when asked
 * (a "no" to the danger screen) until the check has asked for it.
 *
 * Result: `asking` (one question, in Heather's own warm words, and no 9-1-1
 * or severity talk), `decided` (say it as given; the runner has already raised
 * the alert for a RED or YELLOW), `no_check`, or `unavailable` (today's rules).
 */
import { buildEmergency911Instruction } from '../emergency-tier-script';
import { decisionLines, type PlaceLine } from './lines';
import type { TurnOutcome } from './runner';
import type { Bilingual, Lang, SymptomChannel, SymptomCheckConfig, SymptomFamily, SymptomLane, SymptomSetting, Tier } from './types';

export const CHECK_SYMPTOM_TOOL_NAME = 'check_symptom';

const FAMILY_HINT: Record<SymptomFamily, string> = {
  chest: 'chest (chest pain, pressure, tightness or discomfort)',
  breathing: 'breathing (short of breath, hard to breathe)',
  heart_rhythm: 'heart_rhythm (a racing, pounding, skipping or fluttering heartbeat)',
};

export interface CheckSymptomToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

const pick = (b: Bilingual, lang: Lang): string => (lang === 'es' ? b.es : b.en);

/** The `answers` object schema for these families (check_symptom, and assess_ed_symptom's chest fields when active). */
export function checkAnswersSchema(config: SymptomCheckConfig, families: readonly SymptomFamily[]): Record<string, unknown> {
  const answers: Record<string, unknown> = {};
  for (const family of families) {
    const f = config.families[family];
    for (const [id, v] of Object.entries(f.vars)) {
      const question = (f.askedVia[id] ?? []).map((q) => f.questions[q]).find((q) => q && !q.channels);
      const asks = question ? ` Fills the answer to: "${question.text.en}"` : '';
      answers[id] =
        v.kind === 'minutes'
          ? { type: 'string', description: `About how many minutes it lasted, as a number like "5", or "unsure".${asks}` }
          : { type: 'string', enum: [...v.values], description: `${family}: what the patient said.${asks}` };
    }
  }
  return { type: 'object', additionalProperties: false, properties: answers };
}

/** The tool for the families active on this conversation (non-ED lanes). */
export function buildCheckSymptomTool(config: SymptomCheckConfig, families: readonly SymptomFamily[]): CheckSymptomToolSchema {
  return {
    name: CHECK_SYMPTOM_TOOL_NAME,
    description: [
      'Run the symptom check. Call it whenever the patient mentions one of these symptoms, with their own words, and again after each answer with the answer fields you heard.',
      'It returns the next question to ask (ask only that one question, in your own warm words, and do not say 9-1-1, the emergency room, or how serious it might be while it asks), or the decision to say as given.',
      'Fill an answer field only from what the patient said on this conversation; leave it out if they did not answer it.',
      'An immediate 9-1-1 sign (they fainted, cannot speak in full sentences, are struggling to breathe) is not a check: escalate as an emergency right away.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        family: {
          type: 'string',
          enum: [...families],
          description: `Which symptom: ${families.map((f) => FAMILY_HINT[f]).join('; ')}.`,
        },
        patientWords: { type: 'string', description: "The patient's own words about it from this conversation, verbatim." },
        answers: checkAnswersSchema(config, families),
      },
      required: ['family', 'patientWords'],
    },
  };
}

/** Parse the tool's arguments; never throws. */
export function parseCheckSymptomArgs(
  raw: unknown,
  families: readonly SymptomFamily[]
): { family: SymptomFamily | null; patientWords: string; answers: Record<string, string | number> } {
  const args = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const family = typeof args.family === 'string' && (families as string[]).includes(args.family) ? (args.family as SymptomFamily) : null;
  const patientWords = typeof args.patientWords === 'string' ? args.patientWords.slice(0, 600) : '';
  const answers: Record<string, string | number> = {};
  if (args.answers && typeof args.answers === 'object') {
    for (const [k, v] of Object.entries(args.answers as Record<string, unknown>)) {
      if (typeof v === 'string' || typeof v === 'number') answers[k] = v;
    }
  }
  return { family, patientWords, answers };
}

export type CheckSymptomToolResult =
  | { status: 'asking'; family: SymptomFamily; question: string; instruction: string }
  | { status: 'decided'; family: SymptomFamily | 'floor'; tier: Tier; escalated: boolean; say: string; instruction: string }
  | { status: 'await_identity'; family: SymptomFamily; instruction: string }
  | { status: 'no_check'; instruction: string }
  | { status: 'unavailable'; instruction: string };

export interface ToolResultContext {
  lane: SymptomLane;
  setting: SymptomSetting;
  channel: SymptomChannel;
  lang: Lang;
  /** Who the alert goes to (the call's destination label), for the 9-1-1 instruction. */
  destinationLabel?: string | null;
  /** ED YELLOW: the where-to-go line for an absorbed decision (the runner carries it on a fresh one). */
  place?: PlaceLine | null;
}

const UNAVAILABLE =
  'The symptom check is unavailable right now. Follow your escalation rules as written: for chest pain, trouble breathing or a racing heartbeat, call create_escalation at level emergency with their words and give the emergency instruction.';

/** What the tool result tells the model, for one runner outcome. */
export function checkSymptomToolResult(config: SymptomCheckConfig, outcome: TurnOutcome, ctx: ToolResultContext): CheckSymptomToolResult {
  const text = ctx.channel === 'sms';
  switch (outcome.kind) {
    case 'failed':
      return { status: 'unavailable', instruction: UNAVAILABLE };
    case 'none':
      return outcome.floor
        ? {
            status: 'no_check',
            instruction:
              'These words carry an immediate emergency sign, which is not a check: call create_escalation at level emergency with their words now and give the emergency instruction.',
          }
        : {
            status: 'no_check',
            instruction:
              'No check: these words are not a current report of that symptom (a denial, a hypothetical, a teach-back answer, or someone else). Do not treat it as one. If the patient does have it now, call check_symptom again with their exact words.',
          };
    case 'await_identity':
      return {
        status: 'await_identity',
        family: outcome.family,
        instruction: `Finish confirming who you are speaking with first. Say: "${pick(config.lines.identityBridge, ctx.lang)}" Then call check_symptom again.`,
      };
    case 'asking': {
      const question = pick(outcome.question.text, ctx.lang);
      return {
        status: 'asking',
        family: outcome.family,
        question,
        instruction: text
          ? 'The reply to this text is set for you (this question). Write one short, warm sentence at most and do not ask anything else.'
          : `Ask this one question now, in your own warm words: "${question}" Do not say 9-1-1, the emergency room, or how serious it might be while the check is asking. When they answer, call check_symptom again with the answer.`,
      };
    }
    case 'decided':
      return decidedResult(config, {
        family: outcome.family,
        tier: outcome.tier,
        why: outcome.why,
        escalated: Boolean(outcome.escalationId) || Boolean(outcome.graceUntil),
        place: outcome.place,
        ctx,
      });
    case 'absorbed':
      if (outcome.recent) {
        return decidedResult(config, {
          family: outcome.family,
          tier: outcome.tier,
          why: outcome.why,
          escalated: Boolean(outcome.escalationId),
          place: ctx.place ?? null,
          ctx,
        });
      }
      return {
        status: 'decided',
        family: outcome.family,
        tier: outcome.tier,
        escalated: true,
        say: pick(outcome.safetyLine, ctx.lang),
        instruction: `This symptom was already checked in this conversation. Do not ask about it again and do not raise a new alert for it. Say: "${pick(outcome.safetyLine, ctx.lang)}"`,
      };
  }
}

function decidedResult(
  config: SymptomCheckConfig,
  i: { family: SymptomFamily | 'floor'; tier: Tier; why: Bilingual | null; escalated: boolean; place: PlaceLine | null; ctx: ToolResultContext }
): CheckSymptomToolResult {
  const { ctx } = i;
  const say = decisionLines(config, {
    family: i.family,
    tier: i.tier,
    why: i.why,
    lane: ctx.lane,
    setting: ctx.setting,
    channel: ctx.channel,
    lang: ctx.lang,
    place: i.place,
  });
  const alerted = i.escalated
    ? 'The care team alert has already gone out for this; do not call create_escalation for it.'
    : i.tier === 'green'
      ? 'No alert is needed; it is noted for the care team.'
      : `The alert did not go out: call create_escalation at level ${i.tier === 'red' ? 'emergency' : 'urgent'} with their words now.`;
  if (i.tier === 'red' && ctx.channel !== 'sms' && ctx.setting === 'at_home') {
    const why = i.why ? pick(i.why, ctx.lang) : '';
    const script = buildEmergency911Instruction(ctx.lang, { destinationLabel: ctx.destinationLabel ?? null });
    return {
      status: 'decided',
      family: i.family,
      tier: i.tier,
      escalated: i.escalated,
      say: [why, script].filter(Boolean).join(' '),
      instruction: `${why ? `Say this one sentence of why: "${why}" Then give` : 'Give'} the emergency instruction, word for word: "${script}" ${alerted}`,
    };
  }
  return {
    status: 'decided',
    family: i.family,
    tier: i.tier,
    escalated: i.escalated,
    say,
    instruction:
      ctx.channel === 'sms'
        ? `The reply to this text is set for you (the decision). Do not add other advice and do not say anyone will call them. ${alerted}`
        : `Say this, in these words or very close: "${say}" ${alerted} Then continue the call.`,
  };
}
