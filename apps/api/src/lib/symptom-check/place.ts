/**
 * Where a symptom-check YELLOW sends an ED patient (program delta 5.2): WS-B's
 * where-to-go resolver, never a fixed "call your doctor's office today". With
 * ED_WHERE_TO_GO off there is no place, and the lines keep today's doctor's
 * office sentence (WS-B's own switch-off contract).
 */
import { isEdWhereToGoEnabled } from '../../../../../packages/triage/src/ed-pilot/settings';
import type { PlaceLine } from '../../../../../packages/triage/src/symptom-check/lines';
import type { Lang } from '../../../../../packages/triage/src/symptom-check/types';
import { resolveForConversation } from '../../../../../packages/triage/src/where-to-go/resolve';
import type { WhereToGoConversation } from '../../../../../packages/triage/src/where-to-go/types';
import type { EdWhereToGoInputs } from '../where-to-go';

/** The resolver's line for these words, as a YELLOW (never less urgent than YELLOW). */
export function placeFromConversation(conversation: WhereToGoConversation | null | undefined, words: string): PlaceLine | null {
  if (!conversation || !isEdWhereToGoEnabled()) return null;
  try {
    const resolved = resolveForConversation(conversation, words, 'yellow');
    return {
      line: resolved.spokenLine ?? resolved.result.line,
      destination: resolved.result.destination,
      lang: (conversation.language ?? 'en') as Lang,
    };
  } catch {
    return null;
  }
}

/** A where-to-go conversation from the ED context's inputs (texts and calls build theirs the same way). */
export function conversationFromInputs(
  inputs: EdWhereToGoInputs | undefined,
  i: { language: string | null | undefined; setting: 'in_ed' | 'at_home'; channel: 'voice' | 'sms' }
): WhereToGoConversation | null {
  if (!inputs) return null;
  return {
    conditionIds: inputs.conditionIds ?? [],
    paperWarnings: inputs.paperWarnings ?? [],
    ...(inputs.officeContact ? { officeContact: inputs.officeContact } : {}),
    ...(inputs.doctorContact ? { doctorContact: inputs.doctorContact } : {}),
    officeHours: inputs.officeHours ?? null,
    setting: i.setting,
    language: i.language === 'es' ? 'es' : 'en',
    channel: i.channel,
  };
}

/** For a row with no live conversation (the sweep's unresolved text): loads the patient's ED context. */
export async function edPlaceForPatient(
  patient: { id: string; language?: string | null },
  _family: string,
  words: string,
  i: { setting: 'in_ed' | 'at_home'; channel: 'voice' | 'sms' }
): Promise<PlaceLine | null> {
  if (!isEdWhereToGoEnabled()) return null;
  const { buildEdDischargeContextForPatient } = await import('../ed-discharge-context');
  const result = await buildEdDischargeContextForPatient(patient.id);
  const conversation = conversationFromInputs(result.whereToGo, { language: patient.language, setting: i.setting, channel: i.channel });
  return placeFromConversation(conversation, words || 'chest pain');
}
