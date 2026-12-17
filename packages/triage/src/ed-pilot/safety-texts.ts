/**
 * Fixed patient-facing lines for ED safety and operations (ED pilot program
 * 2026-10-16, Appendix C). Pure. English: the WCM ED study is English only
 * (IRB v5); Spanish ED patients get the same meaning (owing a Spanish clinician
 * review, OWED O11).
 */

/**
 * The care-team words after "from your" ("care team", "emergency department's
 * follow-up team"), from the patient's destination label
 * (escalation-destination-label.ts). Strips a leading "your"/"the"/"su"/"el".
 */
export function careTeamLabelForText(label: string | null | undefined, lang: 'en' | 'es' = 'en'): string {
  const fallback = lang === 'es' ? 'equipo de cuidado' : 'care team';
  const raw = (label ?? '').trim();
  if (!raw) return fallback;
  // A label that names people ("Jeanette and Kay, your care managers") does not
  // fit "from your ..."; use the generic team.
  if (/,/.test(raw)) return fallback;
  return raw.replace(/^(your|the|su|sus|el|la)\s+/i, '').trim() || fallback;
}

/**
 * L21: the post-emergency check text (D9). No reply needed. Like L22 and L23 it
 * shows on the lock screen, so a label that names a care setting becomes "care
 * team" (R1-21).
 */
export function buildPostEmergencyCheckText(label: string | null | undefined, lang: 'en' | 'es' = 'en'): string {
  const team = voicemailSafeTeamLabel(label, lang);
  return lang === 'es'
    ? `Soy Heather, de su ${team}. Quería saber cómo está. ¿Pudo recibir ayuda? No hace falta que responda si está ocupado.`
    : `This is Heather from your ${team}, checking in. Were you able to get help? No need to reply if you're busy.`;
}

/** L19: Heather's words when the patient asks for no texts (F12). */
export const ED_NO_TEXTS_LINE_EN = "Got it, no texts. I'll reach you by phone for the next check-ins.";
export const ED_NO_TEXTS_LINE_ES = 'Entendido, sin mensajes de texto. Me comunicaré con usted por teléfono en los próximos contactos.';

/**
 * "No texts" (F12, 6.6.3): caseContext.contactPreferences.texts === false.
 * Accepts the raw JSON string column or an object. Anything else = texts allowed
 * (today's behavior).
 */
export function patientAllowsTexts(caseContext: unknown): boolean {
  let ctx: unknown = caseContext;
  if (typeof ctx === 'string') {
    try {
      ctx = JSON.parse(ctx);
    } catch {
      return true;
    }
  }
  if (!ctx || typeof ctx !== 'object') return true;
  const prefs = (ctx as { contactPreferences?: unknown }).contactPreferences;
  if (!prefs || typeof prefs !== 'object') return true;
  return (prefs as { texts?: unknown }).texts !== false;
}

/**
 * The team words for a voicemail or a missed-call text (F17, S18: no health
 * detail). Anyone near the phone can hear a voicemail or see a text preview, so
 * a label that names a care setting ("the emergency department's follow-up
 * team", the WCM ED default) becomes the generic "care team".
 */
const HEALTH_SETTING_RE = /\b(emergenc\w*|ed|er|hospital\w*|urgen\w*|clinic\w*|cl[ií]nica\w*|departamento|department)\b/i;

export function voicemailSafeTeamLabel(label: string | null | undefined, lang: 'en' | 'es' = 'en'): string {
  const team = careTeamLabelForText(label, lang);
  if (!HEALTH_SETTING_RE.test(team)) return team;
  return lang === 'es' ? 'equipo de cuidado' : 'care team';
}

/** L22: the voicemail an at-home ED call leaves (F17). No health detail, no "please call us back". */
export function buildEdVoicemailMessage(label: string | null | undefined, lang: 'en' | 'es' = 'en'): string {
  const team = voicemailSafeTeamLabel(label, lang);
  return lang === 'es'
    ? `Hola, soy Heather, la asistente de cuidado con inteligencia artificial de su ${team}. Lamento no encontrarle. Volveré a intentarlo más tarde. Por favor, guarde este número.`
    : `Hi, this is Heather, the AI care companion from your ${team}. Sorry I missed you. I'll try again later. Please save this number.`;
}

/** L23: the one text after a missed at-home ED call, when texts are allowed (F17). */
export function buildEdMissedCallText(label: string | null | undefined, lang: 'en' | 'es' = 'en'): string {
  const team = voicemailSafeTeamLabel(label, lang);
  return lang === 'es'
    ? `Heather, de su ${team}, intentó llamarle. Volveré a intentarlo más tarde. Puede responder aquí cuando quiera.`
    : `Heather from your ${team} tried to call. I'll try again later. You can reply here any time.`;
}

/**
 * What an ED call does when a machine answers (F17, D16), behind ED_SAFETY_OPS:
 *  - 'in_ed': the RA-started in-ED session hangs up with no message and no
 *    missed-call text; the RA retries (no automatic retry); dashboard "not reached".
 *  - 'at_home': L22, then L23 if texts are allowed.
 *  - null: not an ED call (or wound care): resolveVoicemailAction exactly as today.
 */
export type EdVoicemailKind = 'in_ed' | 'at_home';

export function edVoicemailKindFor(input: {
  isEdPatient: boolean;
  presetKey?: string | null;
  callVariant?: string | null;
  purpose?: string | null;
}): EdVoicemailKind | null {
  if (!input.isEdPatient) return null;
  if (input.presetKey === 'ed_wound_care' || input.callVariant === 'wound_care') return null;
  const purpose = (input.purpose ?? '').replace(/^manual_/, '');
  if (input.callVariant === 'teach_back' || purpose === 'ed_teachback_session') return 'in_ed';
  return 'at_home';
}
