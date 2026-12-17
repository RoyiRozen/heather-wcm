/**
 * Turns what the conversation already holds (its where-to-go inputs and the
 * tool's arguments) into the decision's facts and context. Pure: the table is
 * passed in, nothing is looked up.
 */
import { rowsFor } from '../where-to-go/config';
import { isOfficeOpen } from '../where-to-go/resolve';
import type { WhereToGoConfig, WhereToGoConversation, WhereToGoSign } from '../where-to-go/types';
import type { ComparedToDischarge, TriageContext, TriageFacts, TriageSign, YesNoUnknown } from './types';

const TREND_TO_BASELINE: Record<string, ComparedToDischarge> = {
  WORSE: 'worse',
  SAME: 'same',
  BETTER: 'better',
  RESOLVED: 'gone',
};

const yesNo = (value: unknown): YesNoUnknown => {
  const v = typeof value === 'string' ? value.trim().toLowerCase() : typeof value === 'boolean' ? (value ? 'yes' : 'no') : '';
  return v === 'yes' || v === 'true' ? 'yes' : v === 'no' || v === 'false' ? 'no' : 'unknown';
};

/**
 * The facts in an assess_ed_symptom call. Today's tool carries `trend`
 * (WORSE / SAME / BETTER / RESOLVED) and, on chest calls, `chestNow`; the
 * baseline fields (`comparedToDischarge`, `happeningNow`) arrive with step 3.
 */
export function factsFromAssessArgs(args: Record<string, unknown>): TriageFacts {
  const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
  const explicit = text(args.comparedToDischarge).toLowerCase();
  const compared: ComparedToDischarge = (['new', 'worse', 'different', 'same', 'better', 'gone'] as const).includes(explicit as never)
    ? (explicit as ComparedToDischarge)
    : TREND_TO_BASELINE[text(args.trend).toUpperCase()] ?? 'unknown';
  const now = yesNo(args.happeningNow) !== 'unknown' ? yesNo(args.happeningNow) : yesNo(args.chestNow);
  return {
    patientWords: text(args.patientWords),
    answers: text(args.assessmentAnswers),
    comparedToDischarge: compared,
    happeningNow: compared === 'gone' && now === 'unknown' ? 'no' : now,
  };
}

const en = (sign: { text: { en: string } }): string => sign.text.en;

/**
 * The patient's lists for the decision. The call-9-1-1 signs are the universal
 * list plus their own rows' entries the table marks as 9-1-1 (every sign of a
 * row whose action is 9-1-1, and single signs flagged call911).
 */
export function buildTriageContext(input: {
  config: WhereToGoConfig | null | undefined;
  conversation: WhereToGoConversation | null | undefined;
  channel: TriageContext['channel'];
  setting?: TriageContext['setting'];
  diagnosisLabel?: string | null;
  now?: Date;
  /** Brock's RED and YELLOW items for the patient's conditions; when RED is non-empty they decide urgency. */
  brock?: { red: TriageSign[]; yellow: TriageSign[] } | null;
}): TriageContext {
  const { config, conversation } = input;
  const rows = config && conversation ? rowsFor(config, conversation.conditionIds) : [];
  const brockMode = Boolean(input.brock && input.brock.red.length > 0);
  // Brock mode: only Brock's RED items may carry a 911 decision (clear
  // universal signs already decided at the floor). Otherwise today's list.
  const call911Signs: TriageSign[] = brockMode
    ? [...input.brock!.red]
    : (config?.universal911 ?? []).map((sign) => ({ id: sign.id, text: en(sign) }));
  const erSigns: string[] = [];
  const seen = new Set<string>();
  const add = (list: string[], line: string) => {
    const key = line.trim().toLowerCase();
    if (!key || seen.has(key)) return;
    seen.add(key);
    list.push(line.trim());
  };
  const officeSigns: string[] = [];
  const doctorSigns: string[] = [];
  const expected: string[] = [];
  for (const row of rows) {
    const signs: WhereToGoSign[] = [...row.er.keySigns, ...row.er.otherSigns];
    for (const sign of signs) {
      if ((row.er.actionIs911 || sign.call911) && !brockMode) {
        call911Signs.push({ id: `row:${row.conditionId}:${sign.id}`, text: en(sign) });
      } else {
        add(erSigns, en(sign));
      }
    }
    for (const entry of row.edFollowUpOffice) add(officeSigns, en(entry));
    for (const entry of row.regularDoctor) add(doctorSigns, en(entry));
    for (const entry of row.expected) add(expected, en(entry));
  }
  for (const line of conversation?.paperWarnings ?? []) add(erSigns, line);
  return {
    setting: input.setting ?? conversation?.setting ?? 'at_home',
    channel: input.channel,
    diagnosisLabel: input.diagnosisLabel ?? (rows.length ? rows.map((row) => row.label.en).join(', ') : null),
    call911Signs,
    erSigns,
    officeSigns,
    doctorSigns,
    expected,
    officeAvailable: isOfficeOpen(conversation?.officeHours ?? null, input.now ?? new Date()),
    ...(brockMode ? { brockRed: input.brock!.red, brockYellow: input.brock!.yellow } : {}),
  };
}
