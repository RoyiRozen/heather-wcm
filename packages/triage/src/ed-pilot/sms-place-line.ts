/**
 * The place line for a texted sign (moved from routes/webhooks.ts so it can be
 * tested; behavior kept): a table or paper match, or an unmatched YELLOW
 * symptom (R1-07); undefined keeps today's text. `overdose` (R1-09): a medicine
 * taken in too large an amount, so the reply names no second place.
 *
 * R2 P0-2: an emergency, or words with any 911 sign, never take the overdose
 * shortcut; the 911 line wins. R2 P2-16: WS-F's acetaminophen check runs only
 * with ED_SAFETY_OPS on. R2 P2-8: a resolver failure keeps today's text (the
 * 911 sentence when the 911 line must win). Pure; never throws.
 */
import { escalationNamesSymptom, normalizeEscalationCategory } from '../escalation-prompts';
import { namesOverdose } from '../where-to-go/lines';
import { resolveForConversation } from '../where-to-go/resolve';
import type { WhereToGoConversation } from '../where-to-go/types';
import { ED_CALL_911_NOW_LINE, emergencyOverridesOverdose } from './emergency-wins';
import { edOverdoseDestinationLine } from './overdose-text';
import { isEdSafetyOpsEnabled } from './settings';

export function edSmsPlaceLine(conversation: WhereToGoConversation, args: unknown): { line?: string; overdose?: boolean } {
  const a = (args ?? {}) as { patientMessage?: unknown; reason?: unknown; level?: unknown; promptType?: unknown };
  const symptom = [a.patientMessage, a.reason].filter((p): p is string => typeof p === 'string' && p.trim().length > 0).join('. ');
  if (!symptom) return {};
  const promptType = typeof a.promptType === 'string' ? a.promptType : '';
  const patientMessage = typeof a.patientMessage === 'string' ? a.patientMessage : null;
  const reason = typeof a.reason === 'string' ? a.reason : null;
  const overdose =
    (normalizeEscalationCategory(promptType) === 'medication-dosing' && namesOverdose(symptom)) ||
    (isEdSafetyOpsEnabled() && Boolean(edOverdoseDestinationLine({ promptType, patientMessage, reason })));
  const emergencyWins = overdose ? emergencyOverridesOverdose({ level: a.level, words: symptom, conversation }) : false;
  if (overdose && !emergencyWins) return { overdose: true };
  try {
    const line = resolveForConversation(conversation, symptom, a.level === 'emergency' || emergencyWins ? 'red' : 'yellow', undefined, undefined, {
      symptomDefault: escalationNamesSymptom(promptType),
    }).spokenLine;
    return line ? { line } : emergencyWins ? { line: ED_CALL_911_NOW_LINE } : {};
  } catch {
    return emergencyWins ? { line: ED_CALL_911_NOW_LINE } : {};
  }
}
