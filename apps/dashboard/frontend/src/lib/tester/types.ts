/**
 * Tester workflow (/try): the shapes the API sends the page. Mirrors
 * apps/api/src/lib/tester/view.ts and case.ts; the page never invents content.
 */
export type TesterStage = 'case' | 'call1' | 'feedback1' | 'call2' | 'feedback2' | 'wrapup' | 'done';
export type TesterCallStep = 'teach_back' | 'follow_up';
export type TesterAnswerValue = string | number | string[];
export type TesterAnswers = Record<string, TesterAnswerValue>;

export type TesterRole =
  | 'physician'
  | 'nurse'
  | 'advanced_practice'
  | 'care_manager'
  | 'other_clinician'
  | 'not_clinician'
  | 'other';

export interface TesterQuestionOption {
  value: string;
  label: string;
}

export interface TesterQuestion {
  id: string;
  kind: 'rating' | 'choice' | 'multi' | 'text';
  title: string;
  help?: string;
  options?: TesterQuestionOption[];
  optional?: boolean;
  placeholder?: string;
  showIf?: { question: string; values: string[] };
}

export type TesterSeverity = 'unsafe' | 'missed' | 'partial' | 'thorough' | 'exemplar' | 'note';

export interface TesterAnnotation {
  turn_idx: number;
  severity: TesterSeverity;
  text: string;
  audio_ref: string | null;
}

export type TesterAlertZone = 'red' | 'yellow';
export type TesterTier = 'red' | 'yellow' | 'none';

/** An alert Heather raised on the call (an escalation on the tester's synthetic patient). */
export interface TesterAlertView {
  id: string;
  zone: TesterAlertZone;
  levelLabel: string;
  topic: string;
  reason: string;
  notificationStatus: string | null;
  createdAt: string;
}

export interface TesterCallView {
  id: string;
  step: TesterCallStep;
  attempt: number;
  status: 'in_progress' | 'ready' | 'failed';
  problem: string | null;
  feedbackStatus: 'none' | 'draft' | 'complete';
  answers: TesterAnswers;
  turnAnnotations: TesterAnnotation[];
  startedAt: string;
  alerts: TesterAlertView[];
  actualTier: TesterTier;
}

export interface TesterStepView {
  step: TesterCallStep;
  attemptsUsed: number;
  attemptsLeft: number;
  current: TesterCallView | null;
  review: TesterCallView | null;
  questions: TesterQuestion[];
}

export type TesterMedicationAction = 'start' | 'continue' | 'stop';

export interface TesterCaseMedication {
  action: TesterMedicationAction;
  actionLabel: string;
  name: string;
  strength: string;
  commonName: string;
  purpose: string;
  instructions: string;
}

export type TesterCaseBlock =
  | { kind: 'heading'; text: string }
  | { kind: 'subheading'; text: string }
  | { kind: 'label'; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'bullets'; items: string[] }
  | { kind: 'checklist'; items: string[] }
  | { kind: 'changes'; groups: Array<{ label: string; items: string[] }>; footer: string }
  | { kind: 'place'; title: string; note: string; lines: string[] }
  | { kind: 'facts'; items: Array<{ label: string; value: string }> }
  | { kind: 'medications'; label: string; medications: TesterCaseMedication[] }
  | { kind: 'contacts'; groups: Array<{ label: string; items: string[] }> };

/** Dec 16, 2026: an ED run or a heart failure run. */
export type TesterProgram = 'ed' | 'hf';

export interface TesterCaseView {
  key: string;
  program: TesterProgram;
  /** "Diarrhea", "Chest pain"... (Dec 2, 2026: the tester picks the case). */
  conditionLabel: string;
  /** "High quality", "Average quality" or "Poor quality" papers. */
  qualityLabel: string;
  visitDateIso: string;
  /** The exact discharge PDF, a static file of this site. HF cases have none. */
  pdfUrlPath: string | null;
  summary: {
    headline: string;
    story: string;
    whatWasFound: string[];
    medicineChanges: Array<{ action: TesterMedicationAction; label: string; text: string }>;
    followUps: string[];
    warningSigns: string[];
    /** HF only: the papers' other lines (fluid limit, weighing, equipment). */
    homeCare?: string[];
  };
  document: { title: string; pages: Array<{ number: number; blocks: TesterCaseBlock[]; footer: string }> };
}

/** The cases a tester can pick (GET /api/tester/config). ED keys are `<condition>.<quality>`, HF keys `hf.<case>`. */
export interface TesterCaseOptions {
  conditions: Array<{ key: string; label: string }>;
  qualities: Array<{ key: string; label: string }>;
  /** Dec 16, 2026: heart failure cases (absent from an older server). */
  hfCases?: Array<{ key: string; label: string; detail: string }>;
  defaultCaseKey: string;
}

export interface TesterSessionView {
  id: string;
  firstName: string;
  phoneLast4: string;
  stage: TesterStage;
  case: TesterCaseView;
  steps: Record<TesterCallStep, TesterStepView>;
  finalQuestions: TesterQuestion[];
  finalAnswers: TesterAnswers;
  shortCallTurns: number;
}

export interface TesterTranscriptTurn {
  idx: number;
  role: 'user' | 'assistant';
  text: string;
}

export interface TesterTranscriptView {
  callId: string;
  step: TesterCallStep;
  turns: TesterTranscriptTurn[];
  annotations: TesterAnnotation[];
  /** Dec 7, 2026: the call is still going (lines keep arriving; no grading yet). */
  live?: boolean;
}

/** Dec 7, 2026: one run in the tester's "your runs" list. */
export interface TesterRunSummary {
  id: string;
  isCurrent: boolean;
  caseKey: string;
  program?: TesterProgram;
  conditionLabel: string;
  qualityLabel: string;
  startedAt: string;
  stage: TesterStage;
  progress: string;
  /** At least one call reached the tester. */
  tested: boolean;
  calls: Record<TesterCallStep, { finished: boolean; overall: number | null }>;
}
