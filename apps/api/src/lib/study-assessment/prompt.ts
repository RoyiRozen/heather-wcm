/**
 * The study assessment in the in-ED session (WS-C, PLAN 6.3.4, D20, invariant 9;
 * ED_STUDY_ASSESSMENT, OFF by default until O1). Pure.
 *
 * For a WCM ED study participant, English only: the IRB 10-item block
 * (instructions, confidence preface, 5 confidence items, open preface, 5 open
 * items) word for word, one per turn, after the greeting and BEFORE any
 * teaching (pre), and again after the teaching (post). Nothing is taught or
 * corrected inside a block. The pre answers are the teach-back's ask-once:
 * Heather teaches by topic, tailored to them, and logs each topic once with the
 * pre answer as the patient's words. A symptom happening now follows the in-ED
 * rule (tell the nurse or doctor now).
 */
import { STUDY_PROTOCOL_ID, type CaseContextStudy, type StudyInstrument } from './types';

/** `caseContext.study` (or the ED context's `study`) marks a participant. */
export function isStudyParticipant(value: unknown): boolean {
  let study: unknown = value;
  if (typeof value === 'string') {
    try {
      study = (JSON.parse(value) as Record<string, unknown>)?.study;
    } catch {
      return false;
    }
  } else if (value && typeof value === 'object' && 'study' in (value as Record<string, unknown>)) {
    study = (value as Record<string, unknown>).study;
  }
  const s = study as Partial<CaseContextStudy> | null | undefined;
  return Boolean(s && s.protocol === STUDY_PROTOCOL_ID && s.participant === true);
}

/** The greeting says how long the session takes (the IRB says 5 to 8 minutes per administration). */
export const STUDY_GREETING_LENGTH = {
  from: 'It takes about five minutes',
  to: 'It takes about 15 minutes',
} as const;

/** The answer choices as said aloud; the staff-only note "(not scored)" is not spoken. */
function scaleLine(instrument: StudyInstrument): string {
  return instrument.scale
    .map((s) =>
      s.value === 'na'
        ? `or ${s.label.replace(/\s*\(not scored\)\s*$/i, '')} (record "na")`
        : `${s.value} ${s.label}`
    )
    .join(', ');
}

function itemLines(instrument: StudyInstrument): string[] {
  const lines: string[] = [];
  lines.push(`1. Say, word for word: "${instrument.instructions}"`);
  lines.push(
    `2. Say, word for word: "${instrument.confidencePreface}" Then say the answer choices once: ${scaleLine(instrument)}. Say them again whenever they ask or seem unsure.`
  );
  lines.push('3. Ask each confidence statement below, word for word, one per turn. Record the number they choose (or "na") with kind "likert" and its domain:');
  for (const item of instrument.confidenceItems) lines.push(`   Domain ${item.domain} (${item.label}): "${item.text}"`);
  lines.push(`4. Say, word for word: "${instrument.openPreface}"`);
  lines.push('5. Then ask each question below, word for word, one per turn. Record their answer in their own words, exactly, with kind "open" and its domain:');
  for (const item of instrument.openItems) lines.push(`   Domain ${item.domain} (${item.label}): "${item.text}"`);
  return lines;
}

const INSIDE_THE_BLOCK = [
  'Inside the block: one question per turn; after each answer say only a short "Thank you" and ask the next question (a repeated short thank you is fine here: the DO NOT REPEAT YOURSELF rule does not apply inside the study block). Do not teach, correct, explain, praise or comment on any answer. If they ask you something, say you will come back to it right after these questions, and answer it as soon as the last study question is done.',
  'If they say they have a serious symptom happening right now, stop the questions: tell them to tell their nurse or doctor now (the in-ED rule), call create_escalation, and go on with the questions only when they are ready.',
];

/** The pre block: after the greeting, before any teaching. */
export function buildStudyAssessmentPreBlock(instrument: StudyInstrument): string {
  return [
    '=== STUDY QUESTIONS BEFORE ANY TEACHING (research study, IRB wording; ask them first) ===',
    'This patient is in the WCM ED study. Right after the greeting, before you teach or explain anything, ask the study questions below in this order and record each answer with record_study_assessment_item (timepoint "pre") right after they answer.',
    ...INSIDE_THE_BLOCK,
    ...itemLines(instrument),
    'AFTER THE STUDY QUESTIONS: teach by topic as the conversation plan says, shaped by their answers. Their open answers ARE their teach-back answers, so do not ask the teach-back questions in the stages or the TEACH-BACK section. For each topic, right after you teach it: praise what they got right in their answer, correct anything wrong, plainly, once, and add what was missing; then call log_teach_back_result once for that topic with their study answer as patientWords. Which item each answer is logged under: domains 1 and 2, the DIAGNOSIS item in the TEACH-BACK section (itemKey "DIAGNOSIS_AND_UNCERTAINTY" when it lists none); domain 3, the NEW MEDICINE item and the HOME CARE item, each logged once with the domain 3 answer; domain 4, the FOLLOW-UP item ("FOLLOW_UP_APPOINTMENTS" when it lists none); domain 5, the WARNING SIGNS item ("RETURN_PRECAUTIONS" when it lists none).',
  ].join('\n');
}

/** The post block: after the warning signs, before the close. */
export function buildStudyAssessmentPostBlock(instrument: StudyInstrument): string {
  return [
    '=== STUDY QUESTIONS AFTER THE TEACHING (research study, IRB wording; before the close) ===',
    'After the warning signs and before the close, ask the same study questions again, in the same order, and record each answer with record_study_assessment_item (timepoint "post"). Record only.',
    ...INSIDE_THE_BLOCK,
    ...itemLines(instrument),
    'After the last question: if any answer in this block was unsafe (for example driving themselves with chest pain, or waiting at home with a warning sign), give ONE plain correction now, then go to the close.',
  ].join('\n');
}
