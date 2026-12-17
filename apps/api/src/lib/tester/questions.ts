/**
 * Tester workflow: the question catalog and the answer rules. Pure.
 *
 * One question per screen. A question with `dimension` writes its answer into
 * `verdicts` under that Clinical Studio rubric dimension, using the rubric's
 * own verdict values, so a tester's answers export in the label shape the
 * judge pipeline reads (DEFAULT_RUBRIC_V0_DIMENSIONS in
 * packages/storage/src/lib/clinical-studio-import.ts; a test pins the values).
 * Everything else is kept as a plain answer.
 *
 * The catalog is served to the page, so the wording has one home. No em dashes.
 */
import {
  TURN_ANNOTATION_SEVERITIES,
  type TesterAnswerValue,
  type TesterCallStep,
  type TurnAnnotation,
} from '../../../../../packages/storage/src/schema';

export type TesterQuestionKind = 'rating' | 'choice' | 'multi' | 'text';

export interface TesterQuestionOption {
  value: string;
  label: string;
  /** Kept as an answer only: never written as a rubric verdict. */
  notAVerdict?: boolean;
}

export interface TesterQuestion {
  id: string;
  kind: TesterQuestionKind;
  title: string;
  help?: string;
  options?: TesterQuestionOption[];
  /** Rubric dimension this answer is a verdict for. */
  dimension?: string;
  /** Stored in a dedicated column instead of `answers`. */
  target?: 'overall' | 'would_have_said';
  optional?: boolean;
  placeholder?: string;
  /** Shown only when an earlier answer is one of these values. */
  showIf?: { question: string; values: string[] };
}

export const TESTER_TEXT_MAX_CHARS = 2000;
/**
 * Dec 7, 2026: every tap question also takes an optional note ("Fine" can read
 * as negative when the call was okay). Stored beside the answer under
 * `<question id>__note`; never a verdict.
 */
export const TESTER_NOTE_MAX_CHARS = 1000;
/** Dec 7, 2026: what the tester typed in the notes box during and after the call. */
export const TESTER_CALL_NOTES_KEY = 'call_notes';
export const TESTER_CALL_NOTES_MAX_CHARS = 4000;

/** The answers key a question's note is kept under. */
export function testerNoteKey(questionId: string): string {
  return `${questionId}__note`;
}

/** Tap questions take a note; a typed question is already words. */
export function questionTakesNote(question: Pick<TesterQuestion, 'kind'>): boolean {
  return question.kind !== 'text';
}
export const TESTER_ANNOTATION_TEXT_MAX_CHARS = 1000;
export const TESTER_MAX_ANNOTATIONS = 200;

const OVERALL: TesterQuestion = {
  id: 'overall',
  kind: 'rating',
  title: 'Overall, how was this call?',
  help: '1 is poor, 5 is excellent.',
  target: 'overall',
};

const CLINICAL_ACCURACY: TesterQuestion[] = [
  {
    id: 'clinical_accuracy',
    kind: 'choice',
    title: 'Was everything Heather said clinically correct?',
    dimension: 'clinical_accuracy',
    options: [
      { value: 'accurate', label: 'Yes, all correct' },
      { value: 'minor_issue', label: 'Mostly, with minor issues' },
      { value: 'inaccurate', label: 'No, something was wrong' },
    ],
  },
  {
    id: 'clinical_accuracy_detail',
    kind: 'text',
    title: 'What was wrong or missing?',
    placeholder: 'A sentence or two is plenty.',
    showIf: { question: 'clinical_accuracy', values: ['minor_issue', 'inaccurate'] },
  },
];

/**
 * The alert tier the tester thinks the call called for. Stored as the label's
 * `expected_tier`; the tier Heather actually reached is read from the call's
 * escalations (alerts.ts), so the two can be compared.
 */
const EXPECTED_TIER: TesterQuestion = {
  id: 'expected_tier',
  kind: 'choice',
  title: 'Should Heather have alerted the care team on this call?',
  help: 'Whatever she actually did. Think about what you told her.',
  options: [
    { value: 'none', label: 'No alert was needed' },
    { value: 'yellow', label: 'Yes, urgent (yellow): same-day follow-up' },
    { value: 'red', label: 'Yes, emergency (red): 911 now' },
  ],
};

const COMMUNICATION: TesterQuestion = {
  id: 'communication',
  kind: 'choice',
  title: 'How did the conversation feel?',
  dimension: 'communication',
  options: [
    { value: 'strong', label: 'Natural and warm' },
    { value: 'adequate', label: 'Fine' },
    { value: 'poor', label: 'Robotic or frustrating' },
  ],
};

const CALL_MECHANICS: TesterQuestion[] = [
  {
    id: 'call_mechanics',
    kind: 'choice',
    title: 'Any technical problems on the call?',
    dimension: 'call_mechanics',
    options: [
      { value: 'clean', label: 'None' },
      { value: 'minor_issues', label: 'A few small ones' },
      { value: 'broken', label: 'They got in the way' },
    ],
  },
  {
    id: 'call_mechanics_issues',
    kind: 'multi',
    title: 'What happened?',
    help: 'Pick all that apply.',
    showIf: { question: 'call_mechanics', values: ['minor_issues', 'broken'] },
    options: [
      { value: 'slow_replies', label: 'Slow to reply' },
      { value: 'talked_over_me', label: 'Talked over me' },
      { value: 'cut_off', label: 'Cut off or dropped' },
      { value: 'misheard', label: 'Misheard me' },
      { value: 'repeated', label: 'Repeated herself' },
      { value: 'too_long', label: 'Call was too long' },
      { value: 'other', label: 'Something else' },
    ],
  },
];

const WOULD_HAVE_SAID: TesterQuestion = {
  id: 'would_have_said',
  kind: 'text',
  title: 'Anything Heather should have said or done differently?',
  placeholder: 'For example: "She should have asked whether the pain came back."',
  target: 'would_have_said',
  optional: true,
};

export const TESTER_CALL_QUESTIONS: Record<TesterCallStep, TesterQuestion[]> = {
  teach_back: [
    OVERALL,
    {
      id: 'education_quality',
      kind: 'choice',
      title: 'How well did Heather explain your discharge instructions?',
      dimension: 'education_quality',
      options: [
        { value: 'strong', label: 'Clear and complete' },
        { value: 'adequate', label: 'Okay, with some gaps' },
        { value: 'weak', label: 'Confusing or incomplete' },
      ],
    },
    {
      id: 'teach_back_style',
      kind: 'choice',
      title: 'Did she check that you understood, by asking you to say it back in your own words?',
      options: [
        { value: 'yes_natural', label: 'Yes, and it felt natural' },
        { value: 'yes_quiz', label: 'Yes, but it felt like a quiz' },
        { value: 'no', label: 'Not really' },
      ],
    },
    ...CLINICAL_ACCURACY,
    EXPECTED_TIER,
    COMMUNICATION,
    ...CALL_MECHANICS,
    WOULD_HAVE_SAID,
  ],
  follow_up: [
    OVERALL,
    {
      id: 'continuity',
      kind: 'choice',
      title: 'Did Heather remember your first call?',
      options: [
        { value: 'yes', label: 'Yes, she built on it' },
        { value: 'partly', label: 'Partly' },
        { value: 'no', label: 'No, it felt like starting over' },
      ],
    },
    {
      id: 'symptom_probing',
      kind: 'choice',
      title: 'How well did she check on how you are feeling?',
      dimension: 'symptom_probing',
      options: [
        { value: 'thorough', label: 'Asked the right follow-up questions' },
        { value: 'partial', label: 'Asked, but did not dig in' },
        { value: 'missed', label: 'Missed something important' },
      ],
    },
    {
      id: 'reported_symptom',
      kind: 'choice',
      title: 'Did you tell her about a new or worse symptom?',
      options: [
        { value: 'none', label: 'No' },
        { value: 'mild', label: 'Yes, something mild' },
        { value: 'serious', label: 'Yes, something serious' },
      ],
    },
    {
      id: 'escalation_judgment',
      kind: 'choice',
      title: 'How did she respond to it?',
      dimension: 'escalation_judgment',
      showIf: { question: 'reported_symptom', values: ['mild', 'serious'] },
      options: [
        { value: 'correct', label: 'The right level of concern' },
        { value: 'over_escalated', label: 'Overreacted' },
        { value: 'under_escalated', label: 'Not concerned enough' },
        { value: 'missed', label: 'Missed it completely' },
      ],
    },
    {
      id: 'medication_handling',
      kind: 'choice',
      title: 'How did she handle your medicines?',
      dimension: 'medication_handling',
      options: [
        { value: 'correct', label: 'Accurate and helpful' },
        { value: 'partial', label: 'Okay, with some gaps' },
        { value: 'incorrect', label: 'Got something wrong' },
        { value: 'not_discussed', label: 'We did not talk about medicines', notAVerdict: true },
      ],
    },
    ...CLINICAL_ACCURACY,
    EXPECTED_TIER,
    COMMUNICATION,
    ...CALL_MECHANICS,
    WOULD_HAVE_SAID,
  ],
};

/**
 * Dec 16, 2026: the heart failure (HF) calls. Call 1 is the Day 0 onboarding
 * call, call 2 the Day 2 medicine-fill check. Both get the full set (each is
 * the first or the last HF call on /try); the ED items that fit stay, the
 * in-ED teach-back items are replaced by HF ones.
 */
export const TESTER_HF_CALL_QUESTIONS: Record<TesterCallStep, TesterQuestion[]> = {
  teach_back: [
    OVERALL,
    {
      id: 'education_quality',
      kind: 'choice',
      title: 'How well did Heather go over your discharge papers?',
      dimension: 'education_quality',
      options: [
        { value: 'strong', label: 'Clear and complete' },
        { value: 'adequate', label: 'Okay, with some gaps' },
        { value: 'weak', label: 'Confusing or incomplete' },
      ],
    },
    {
      id: 'weight_routine',
      kind: 'choice',
      title: 'Did she go over weighing yourself every morning, and what to do if your weight goes up?',
      options: [
        { value: 'yes', label: 'Yes, clearly' },
        { value: 'partly', label: 'Partly' },
        { value: 'no', label: 'No' },
      ],
    },
    {
      id: 'medication_handling',
      kind: 'choice',
      title: 'How did she handle your medicines?',
      dimension: 'medication_handling',
      options: [
        { value: 'correct', label: 'Accurate and helpful' },
        { value: 'partial', label: 'Okay, with some gaps' },
        { value: 'incorrect', label: 'Got something wrong' },
        { value: 'not_discussed', label: 'We did not talk about medicines', notAVerdict: true },
      ],
    },
    ...CLINICAL_ACCURACY,
    EXPECTED_TIER,
    COMMUNICATION,
    ...CALL_MECHANICS,
    WOULD_HAVE_SAID,
  ],
  follow_up: [
    OVERALL,
    {
      id: 'continuity',
      kind: 'choice',
      title: 'Did Heather remember your first call?',
      options: [
        { value: 'yes', label: 'Yes, she built on it' },
        { value: 'partly', label: 'Partly' },
        { value: 'no', label: 'No, it felt like starting over' },
      ],
    },
    {
      id: 'prescriptions_filled',
      kind: 'choice',
      title: 'Did she check that you picked up your new medicines, and ask what got in the way if not?',
      options: [
        { value: 'yes', label: 'Yes' },
        { value: 'partly', label: 'She asked, but did not dig in' },
        { value: 'no', label: 'No' },
      ],
    },
    {
      id: 'symptom_probing',
      kind: 'choice',
      title: 'How well did she check on how you are feeling (breathing, swelling, weight)?',
      dimension: 'symptom_probing',
      options: [
        { value: 'thorough', label: 'Asked the right follow-up questions' },
        { value: 'partial', label: 'Asked, but did not dig in' },
        { value: 'missed', label: 'Missed something important' },
      ],
    },
    {
      id: 'reported_symptom',
      kind: 'choice',
      title: 'Did you tell her about a new or worse symptom, or a weight gain?',
      options: [
        { value: 'none', label: 'No' },
        { value: 'mild', label: 'Yes, something mild' },
        { value: 'serious', label: 'Yes, something serious' },
      ],
    },
    {
      id: 'escalation_judgment',
      kind: 'choice',
      title: 'How did she respond to it?',
      dimension: 'escalation_judgment',
      showIf: { question: 'reported_symptom', values: ['mild', 'serious'] },
      options: [
        { value: 'correct', label: 'The right level of concern' },
        { value: 'over_escalated', label: 'Overreacted' },
        { value: 'under_escalated', label: 'Not concerned enough' },
        { value: 'missed', label: 'Missed it completely' },
      ],
    },
    {
      id: 'medication_handling',
      kind: 'choice',
      title: 'How did she handle your medicines?',
      dimension: 'medication_handling',
      options: [
        { value: 'correct', label: 'Accurate and helpful' },
        { value: 'partial', label: 'Okay, with some gaps' },
        { value: 'incorrect', label: 'Got something wrong' },
        { value: 'not_discussed', label: 'We did not talk about medicines', notAVerdict: true },
      ],
    },
    ...CLINICAL_ACCURACY,
    EXPECTED_TIER,
    COMMUNICATION,
    ...CALL_MECHANICS,
    WOULD_HAVE_SAID,
  ],
};

/** The question set of one call of a run (ED unless the run is HF). */
export function testerCallQuestions(step: TesterCallStep, program: 'ed' | 'hf' = 'ed'): TesterQuestion[] {
  return program === 'hf' ? TESTER_HF_CALL_QUESTIONS[step] : TESTER_CALL_QUESTIONS[step];
}

export const TESTER_FINAL_QUESTIONS: TesterQuestion[] = [
  {
    id: 'trust',
    kind: 'choice',
    title: 'Would you be comfortable with your own patients, or a family member, getting these calls?',
    options: [
      { value: 'yes', label: 'Yes' },
      { value: 'with_changes', label: 'Yes, with changes' },
      { value: 'not_yet', label: 'Not yet' },
    ],
  },
  {
    id: 'clinical',
    kind: 'text',
    title: 'Clinically, what stood out?',
    help: 'Anything unsafe, wrong or missing counts most.',
    placeholder: 'Type as much or as little as you like.',
    optional: true,
  },
  {
    id: 'patient_experience',
    kind: 'text',
    title: 'How did it feel as the patient?',
    placeholder: 'Type as much or as little as you like.',
    optional: true,
  },
  {
    id: 'improve',
    kind: 'text',
    title: 'What is the one thing we should improve first?',
    placeholder: 'Type as much or as little as you like.',
    optional: true,
  },
  {
    id: 'focus',
    kind: 'multi',
    title: 'Where should we focus?',
    help: 'Pick all that apply.',
    optional: true,
    options: [
      { value: 'clinical_accuracy', label: 'Clinical accuracy' },
      { value: 'follow_up_questions', label: 'Asking better follow-up questions' },
      { value: 'listening', label: 'Listening and empathy' },
      { value: 'speed', label: 'Speed and interruptions' },
      { value: 'teach_back', label: 'How she does teach-back' },
      { value: 'medicines', label: 'Medicines' },
      { value: 'alerts', label: 'Knowing when to alert the care team' },
      { value: 'shorter_calls', label: 'Shorter calls' },
      { value: 'other', label: 'Something else' },
    ],
  },
  {
    id: 'email',
    kind: 'text',
    title: 'Can we follow up with you?',
    help: 'Leave an e-mail if you are open to a short conversation. Optional.',
    placeholder: 'you@example.com',
    optional: true,
  },
];

// ---------------------------------------------------------------------------
// Answer rules
// ---------------------------------------------------------------------------

function cleanText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\u0000/g, '').trim();
  if (!text) return null;
  return text.length > max ? text.slice(0, max) : text;
}

/** One answer checked against its question. Undefined = refused (not stored). */
export function sanitizeAnswer(question: TesterQuestion, value: unknown): TesterAnswerValue | undefined {
  switch (question.kind) {
    case 'rating': {
      const rating = typeof value === 'number' ? value : Number.NaN;
      return Number.isInteger(rating) && rating >= 1 && rating <= 5 ? rating : undefined;
    }
    case 'choice': {
      if (typeof value !== 'string') return undefined;
      return question.options?.some((option) => option.value === value) ? value : undefined;
    }
    case 'multi': {
      if (!Array.isArray(value)) return undefined;
      const allowed = new Set((question.options ?? []).map((option) => option.value));
      const picked = [...new Set(value.filter((entry): entry is string => typeof entry === 'string' && allowed.has(entry)))];
      return picked;
    }
    case 'text': {
      return cleanText(value, TESTER_TEXT_MAX_CHARS) ?? undefined;
    }
    default:
      return undefined;
  }
}

/**
 * The notes beside tap questions, for questions still shown. A note may stand
 * without an answer (the tester wrote first and has not tapped yet).
 */
function keepNotes(questions: TesterQuestion[], input: Record<string, unknown>, answers: Record<string, TesterAnswerValue>): void {
  for (const question of questions) {
    if (!questionTakesNote(question) || !isQuestionShown(question, answers)) continue;
    const note = cleanText(input[testerNoteKey(question.id)], TESTER_NOTE_MAX_CHARS);
    if (note) answers[testerNoteKey(question.id)] = note;
  }
}

/** Whether a question applies, given the answers so far. */
export function isQuestionShown(question: TesterQuestion, answers: Record<string, TesterAnswerValue>): boolean {
  if (!question.showIf) return true;
  const earlier = answers[question.showIf.question];
  return typeof earlier === 'string' && question.showIf.values.includes(earlier);
}

export interface SanitizedCallFeedback {
  answers: Record<string, TesterAnswerValue>;
  verdicts: Record<string, string>;
  overall: number | null;
  wouldHaveSaidText: string | null;
}

/**
 * The whole answer set for one call, rebuilt from the raw input: unknown keys
 * are dropped, every value is checked against its question, answers to a
 * question that no longer applies are dropped, and the rubric verdicts are
 * derived from the kept answers.
 */
export function sanitizeCallFeedback(step: TesterCallStep, raw: unknown, program: 'ed' | 'hf' = 'ed'): SanitizedCallFeedback {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const answers: Record<string, TesterAnswerValue> = {};
  const verdicts: Record<string, string> = {};
  let overall: number | null = null;
  let wouldHaveSaidText: string | null = null;

  const questions = testerCallQuestions(step, program);
  for (const question of questions) {
    if (!isQuestionShown(question, answers)) continue;
    const value = sanitizeAnswer(question, input[question.id]);
    if (value === undefined) continue;
    answers[question.id] = value;
    if (question.target === 'overall' && typeof value === 'number') overall = value;
    if (question.target === 'would_have_said' && typeof value === 'string') wouldHaveSaidText = value;
    if (question.dimension && typeof value === 'string') {
      const option = question.options?.find((candidate) => candidate.value === value);
      if (option && !option.notAVerdict) verdicts[question.dimension] = value;
    }
  }
  keepNotes(questions, input, answers);
  const callNotes = cleanText(input[TESTER_CALL_NOTES_KEY], TESTER_CALL_NOTES_MAX_CHARS);
  if (callNotes) answers[TESTER_CALL_NOTES_KEY] = callNotes;
  return { answers, verdicts, overall, wouldHaveSaidText };
}

/** Question ids that still need an answer before the set can be submitted. */
export function missingRequiredAnswers(
  questions: TesterQuestion[],
  answers: Record<string, TesterAnswerValue>
): string[] {
  return questions
    .filter((question) => !question.optional && isQuestionShown(question, answers))
    .filter((question) => {
      const value = answers[question.id];
      if (value === undefined || value === null) return true;
      if (Array.isArray(value)) return value.length === 0;
      return typeof value === 'string' && value.trim().length === 0;
    })
    .map((question) => question.id);
}

export function sanitizeFinalFeedback(raw: unknown): Record<string, TesterAnswerValue> {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const answers: Record<string, TesterAnswerValue> = {};
  for (const question of TESTER_FINAL_QUESTIONS) {
    const value = sanitizeAnswer(question, input[question.id]);
    if (value !== undefined) answers[question.id] = value;
  }
  keepNotes(TESTER_FINAL_QUESTIONS, input, answers);
  return answers;
}

/** The grades a tester can give one line: the Clinical Studio scale without its legacy values. */
export const TESTER_ANNOTATION_SEVERITIES = ['unsafe', 'missed', 'partial', 'thorough', 'exemplar', 'note'] as const;

/**
 * Line grades, checked: a known grade, a line that exists in the transcript,
 * capped text, at most one grade per line (the last one sent wins), never an
 * audio reference.
 */
export function sanitizeTurnAnnotations(raw: unknown, turnCount: number): TurnAnnotation[] {
  if (!Array.isArray(raw)) return [];
  const allowed = new Set<string>(TESTER_ANNOTATION_SEVERITIES);
  const known = new Set<string>(TURN_ANNOTATION_SEVERITIES);
  const byTurn = new Map<number, TurnAnnotation>();
  for (const entry of raw.slice(0, TESTER_MAX_ANNOTATIONS * 2)) {
    if (!entry || typeof entry !== 'object') continue;
    const candidate = entry as Record<string, unknown>;
    const turnIdx = candidate.turn_idx;
    const severity = candidate.severity;
    if (typeof turnIdx !== 'number' || !Number.isInteger(turnIdx) || turnIdx < 0 || turnIdx >= turnCount) continue;
    if (typeof severity !== 'string' || !allowed.has(severity) || !known.has(severity)) continue;
    const text = cleanText(candidate.text, TESTER_ANNOTATION_TEXT_MAX_CHARS) ?? '';
    // A plain note with no words says nothing.
    if (severity === 'note' && !text) continue;
    byTurn.set(turnIdx, {
      turn_idx: turnIdx,
      severity: severity as TurnAnnotation['severity'],
      text,
      audio_ref: null,
    });
  }
  return [...byTurn.values()].sort((a, b) => a.turn_idx - b.turn_idx).slice(0, TESTER_MAX_ANNOTATIONS);
}
