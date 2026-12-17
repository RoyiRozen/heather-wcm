/**
 * What Heather is told to do with a decision: the exact line for the patient
 * and whether to raise an alert. Pure. The patient lines are the where-to-go
 * lines already in use (lineForResult), so a destination sounds the same
 * whether the table or this decision chose it. Wording pending Brock.
 */
import { lineForResult, say911 } from '../where-to-go/lines';
import type { WhereToGoColumn, WhereToGoConfig, WhereToGoConversation, WhereToGoDestination } from '../where-to-go/types';
import type { RequiredQuestionKey } from './decide';
import type { TriageDecision } from './types';

type Lang = 'en' | 'es';

/** Unsure, or the model asked for a person to look: no place to send them, a clinician reviews today. */
export const REVIEW_TODAY_LINE: Record<Lang, string> = {
  en: "I can't tell from here how serious this is, so I'm flagging it for your care team to look at today. If it gets worse, feels different, or you feel unsafe, call 911.",
  es: 'Desde aquí no puedo saber qué tan serio es, así que lo estoy marcando para que su equipo de atención lo revise hoy. Si empeora, se siente diferente, o no se siente seguro, llame al 911.',
};

export interface TriageLineOptions {
  config: WhereToGoConfig | null;
  conversation?: WhereToGoConversation | null;
  language?: Lang;
  channel?: 'voice' | 'sms';
  setting?: 'at_home' | 'in_ed';
}

const COLUMN_FOR: Record<Exclude<TriageDecision['destination'], 'noted'>, WhereToGoColumn> = {
  call_911: 'universal_911',
  go_to_er: 'er_other',
  call_ed_follow_up_office: 'ed_follow_up_office',
  call_regular_doctor: 'regular_doctor',
};

/** The exact words for the patient. */
export function spokenLineFor(decision: TriageDecision, options: TriageLineOptions): string {
  const language = options.language ?? options.conversation?.language ?? 'en';
  const channel = options.channel ?? 'voice';
  if (decision.destination === 'noted' && decision.careTeam === 'same_day') {
    return say911(REVIEW_TODAY_LINE[language], language, channel);
  }
  const destination = (decision.destination === 'noted' ? 'expected' : decision.destination) as WhereToGoDestination;
  const officeUnavailable = decision.adjustments.includes('office_unavailable');
  return lineForResult({
    destination,
    source: 'table',
    // An office that could not be offered sends them to their doctor TODAY (the table's own wording for that).
    column: decision.destination === 'noted' ? 'expected' : officeUnavailable ? 'ed_follow_up_office' : COLUMN_FOR[decision.destination],
    language,
    channel,
    setting: options.setting ?? 'at_home',
    config: options.config,
    contact:
      decision.destination === 'call_ed_follow_up_office'
        ? options.conversation?.officeContact ?? null
        : decision.destination === 'call_regular_doctor'
          ? options.conversation?.doctorContact ?? null
          : null,
  });
}

const AGAIN = ' If they report something new afterwards, call assess_ed_symptom again.';

/** The tool result's instruction for a decided symptom. */
export function instructionFor(decision: TriageDecision, options: TriageLineOptions): string {
  const line = spokenLineFor(decision, options);
  if (decision.destination === 'call_911') {
    return `RED. Say this now, in these words: "${line}" Then call create_escalation with level "emergency" and promptType "ed-red-flag", with their words in the reason. Do not return to the routine agenda.`;
  }
  const alert =
    decision.careTeam === 'same_day'
      ? ' Call create_escalation with level "urgent" and promptType "ed-red-flag", with their words in the reason. Never say anyone will call or reach out to them.'
      : ' Do not call create_escalation for this.';
  if (decision.destination === 'go_to_er') {
    return `YELLOW. Tell them where to go, in these words: "${line}"${alert} Do not return to the routine agenda.${AGAIN}`;
  }
  if (decision.destination === 'noted' && decision.careTeam !== 'same_day') {
    return `GREEN. Nothing here needs them to go anywhere now. Reassure them briefly in your own words, then say: "${line}"${alert} Then continue the call.${AGAIN}`;
  }
  return `${decision.tier}. Say this, in these words: "${line}"${alert} Do not make it more urgent than that. Then continue the call.${AGAIN}`;
}

/** The tool result's instruction while a required question is still owed. */
export function askingInstruction(key: RequiredQuestionKey, question: string): string {
  return `Not decided yet. Ask this one question, in these words, and say nothing about 9-1-1 or where to go while you ask: "${question}" Then call assess_ed_symptom again with their words in patientWords and their answer in ${key}.`;
}
