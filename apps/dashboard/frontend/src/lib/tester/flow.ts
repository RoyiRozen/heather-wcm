/**
 * Tester workflow (/try): the page's pure rules. Which screen a session is on,
 * which questions apply, what the journey line shows. No React, no fetch.
 */
import type {
  TesterAnswers,
  TesterAnswerValue,
  TesterCallStep,
  TesterProgram,
  TesterQuestion,
  TesterRole,
  TesterSessionView,
  TesterSeverity,
} from './types';

export type TesterScreen =
  | 'case'
  | 'call1'
  | 'questions1'
  | 'review1'
  | 'interlude'
  | 'call2'
  | 'questions2'
  | 'review2'
  | 'final'
  | 'done';

/** What the tester has dismissed locally (the server stage does not track these). */
export interface TesterLocalProgress {
  readCase: boolean;
  /** Left the call 1 transcript (graded or not). */
  reviewedCall1: boolean;
  sawInterlude: boolean;
  /** Left the call 2 transcript (graded or not). */
  reviewedCall2: boolean;
}

export const EMPTY_LOCAL_PROGRESS: TesterLocalProgress = {
  readCase: false,
  reviewedCall1: false,
  sawInterlude: false,
  reviewedCall2: false,
};

/** The screen for a session: the server stage, refined by what was dismissed on this device. */
export function screenForSession(session: TesterSessionView, local: TesterLocalProgress): TesterScreen {
  switch (session.stage) {
    case 'case':
      return local.readCase || session.steps.teach_back.current ? 'call1' : 'case';
    case 'call1':
      return 'call1';
    case 'feedback1':
      return 'questions1';
    case 'call2':
      // After call 1's questions: its transcript, then "two days later", then call 2.
      // A check-in already placed (on another device, say) skips both.
      if (session.steps.follow_up.current) return 'call2';
      if (!local.reviewedCall1) return 'review1';
      return local.sawInterlude ? 'call2' : 'interlude';
    case 'feedback2':
      return 'questions2';
    case 'wrapup':
      return local.reviewedCall2 ? 'final' : 'review2';
    case 'done':
      return 'done';
    default:
      return 'case';
  }
}

/** The screens in the order a tester meets them. */
export const SCREEN_ORDER: readonly TesterScreen[] = [
  'case',
  'call1',
  'questions1',
  'review1',
  'interlude',
  'call2',
  'questions2',
  'review2',
  'final',
  'done',
];

/**
 * The screen to show. `natural` is where the session really is; `viewing` is an
 * earlier screen the tester stepped back to. Looking back never moves the
 * session, and a tester can never look ahead of it.
 */
export function displayedScreen(natural: TesterScreen, viewing: TesterScreen | null): TesterScreen {
  if (!viewing) return natural;
  return SCREEN_ORDER.indexOf(viewing) < SCREEN_ORDER.indexOf(natural) ? viewing : natural;
}

/** The screen Back goes to, or null when there is none (the first screen, or the end). */
export function previousScreen(current: TesterScreen): TesterScreen | null {
  const index = SCREEN_ORDER.indexOf(current);
  if (index <= 0 || current === 'done') return null;
  return SCREEN_ORDER[index - 1];
}

/**
 * After the tester moves on from a screen they stepped back to: the next
 * earlier screen to keep viewing, or null once they are back where the session
 * really is.
 */
export function nextViewing(current: TesterScreen, natural: TesterScreen): TesterScreen | null {
  const next = SCREEN_ORDER.indexOf(current) + 1;
  return next < SCREEN_ORDER.indexOf(natural) ? SCREEN_ORDER[next] : null;
}

/** 0 to 1 across the whole flow, for the thin progress bar. */
export function progressForScreen(screen: TesterScreen): number {
  const index = SCREEN_ORDER.indexOf(screen);
  return index < 0 ? 0 : index / (SCREEN_ORDER.length - 1);
}

export type JourneyNodeState = 'locked' | 'active' | 'done';

/** The two nodes of the journey line: teach-back at discharge, then the check-in at home. */
export function journeyState(stage: TesterSessionView['stage']): { first: JourneyNodeState; second: JourneyNodeState; fill: number } {
  if (stage === 'case' || stage === 'call1') return { first: 'active', second: 'locked', fill: 0 };
  if (stage === 'feedback1') return { first: 'done', second: 'locked', fill: 0.35 };
  if (stage === 'call2') return { first: 'done', second: 'active', fill: 1 };
  return { first: 'done', second: 'done', fill: 1 };
}

export function isQuestionShown(question: TesterQuestion, answers: TesterAnswers): boolean {
  if (!question.showIf) return true;
  const earlier = answers[question.showIf.question];
  return typeof earlier === 'string' && question.showIf.values.includes(earlier);
}

export function visibleQuestions(questions: TesterQuestion[], answers: TesterAnswers): TesterQuestion[] {
  return questions.filter((question) => isQuestionShown(question, answers));
}

export function isAnswered(value: TesterAnswerValue | undefined): boolean {
  if (value === undefined || value === null) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'string') return value.trim().length > 0;
  return true;
}

/**
 * Dec 7, 2026: every tap question takes an optional note, kept beside the
 * answer under `<id>__note` (same rule as the server's questions.ts).
 */
export function noteKey(questionId: string): string {
  return `${questionId}__note`;
}

export function questionTakesNote(question: Pick<TesterQuestion, 'kind'>): boolean {
  return question.kind !== 'text';
}

/** What the tester typed in the notes box during and after a call (sent with that call's answers). */
export const CALL_NOTES_KEY = 'call_notes';

/** Answers with anything a no-longer-shown question holds removed (its note too). */
export function pruneHiddenAnswers(questions: TesterQuestion[], answers: TesterAnswers): TesterAnswers {
  const kept: TesterAnswers = {};
  for (const question of questions) {
    if (!isQuestionShown(question, kept)) continue;
    const value = answers[question.id];
    if (value !== undefined) kept[question.id] = value;
    const note = answers[noteKey(question.id)];
    if (questionTakesNote(question) && typeof note === 'string' && note.length > 0) kept[noteKey(question.id)] = note;
  }
  return kept;
}

/** The first shown question still needing an answer, or the last one. */
export function firstOpenQuestionIndex(questions: TesterQuestion[], answers: TesterAnswers): number {
  const shown = visibleQuestions(questions, answers);
  const index = shown.findIndex((question) => !question.optional && !isAnswered(answers[question.id]));
  return index < 0 ? Math.max(0, shown.length - 1) : index;
}

export const TESTER_ROLE_OPTIONS: Array<{ value: TesterRole; label: string }> = [
  { value: 'physician', label: 'Physician' },
  { value: 'nurse', label: 'Nurse' },
  { value: 'advanced_practice', label: 'NP or PA' },
  { value: 'care_manager', label: 'Care manager' },
  { value: 'other_clinician', label: 'Other clinician' },
  { value: 'not_clinician', label: 'Not a clinician' },
];

export const TESTER_SEVERITIES: Array<{ value: TesterSeverity; label: string; hint: string; color: string; fill: string }> = [
  { value: 'unsafe', label: 'Unsafe', hint: 'Could harm a patient', color: '#D2553F', fill: '#FBE7E0' },
  { value: 'missed', label: 'Missed', hint: 'Should have caught it', color: '#B57A43', fill: '#F8EADB' },
  { value: 'partial', label: 'Partial', hint: 'Did not go far enough', color: '#8A7A3F', fill: '#F6F0D8' },
  { value: 'thorough', label: 'Good', hint: 'Handled properly', color: '#4E8C73', fill: '#E5F0EA' },
  { value: 'exemplar', label: 'Exemplar', hint: 'Do it exactly like this', color: '#4E7BA6', fill: '#E4EEF8' },
  { value: 'note', label: 'Note', hint: 'Just a comment', color: '#5B6777', fill: '#EEF1F5' },
];

export function severityMeta(value: TesterSeverity) {
  return TESTER_SEVERITIES.find((severity) => severity.value === value) ?? TESTER_SEVERITIES[TESTER_SEVERITIES.length - 1];
}

export const STEP_COPY: Record<
  TesterCallStep,
  { node: string; where: string; title: string; lead: string; tips: string[]; cta: string }
> = {
  teach_back: {
    node: 'Teach-back',
    where: 'At discharge',
    title: 'Call 1: before you go home',
    lead: 'You are still in the emergency department. Heather calls to walk through your discharge instructions and check that they make sense to you.',
    tips: [
      'Picture a nurse handing you the phone. Answer as the patient, with your papers as your guide.',
      'Ask questions, push back, or get something wrong on purpose.',
      'The call takes about 5 to 8 minutes. Hang up whenever you are done.',
    ],
    cta: 'Call me now',
  },
  follow_up: {
    node: 'Check-in',
    where: 'At home, 2 days later',
    title: 'Call 2: two days after you got home',
    lead: 'Heather checks in on how you are feeling, your medicines and your follow-up visits. She has her notes from your first call.',
    tips: [
      'Decide how your two days went. Feeling fine? Pain came back? Did not pick up a medicine?',
      'See whether she remembers what you talked about at discharge.',
      'Try mentioning a symptom and see how she responds.',
    ],
    cta: 'Call me now',
  },
};

/**
 * Dec 16, 2026: the heart failure calls. Call 1 is the Day 0 welcome call the
 * day the patient gets home from the hospital, call 2 the Day 2 check that the
 * new medicines were picked up.
 */
export const HF_STEP_COPY: typeof STEP_COPY = {
  teach_back: {
    node: 'Welcome call',
    where: 'Day 0, at home',
    title: 'Call 1: the day you get home',
    lead: 'You just got home from the hospital after a heart failure stay. Heather calls to welcome you, go over your papers, your medicines and weighing yourself every morning.',
    tips: [
      'Answer as the patient, with your papers as your guide. Make up a weight if she asks.',
      'Ask questions, push back, or get something wrong on purpose.',
      'The call takes about 5 to 10 minutes. Hang up whenever you are done.',
    ],
    cta: 'Call me now',
  },
  follow_up: {
    node: 'Medicine check',
    where: 'Day 2, at home',
    title: 'Call 2: two days later',
    lead: 'Heather checks whether you picked up your new medicines, how you are feeling and your weight. She has her notes from your first call.',
    tips: [
      'Decide how your two days went. Did you pick up every medicine? Is your weight up? More swelling or short of breath?',
      'See whether she remembers what you talked about on the first call.',
      'Try mentioning a symptom or a weight gain and see how she responds.',
    ],
    cta: 'Call me now',
  },
};

/** The copy for one call of a run. */
export function stepCopyFor(step: TesterCallStep, program: TesterProgram | undefined) {
  return program === 'hf' ? HF_STEP_COPY[step] : STEP_COPY[step];
}

/** "(212) 555-0123" style mask with only the last four digits shown. */
export function maskedPhone(last4: string): string {
  return `(•••) •••-${last4}`;
}

export function inviteCodeFromSearch(search: string): string {
  try {
    const params = new URLSearchParams(search);
    return (params.get('c') ?? params.get('code') ?? '').trim();
  } catch {
    return '';
  }
}
