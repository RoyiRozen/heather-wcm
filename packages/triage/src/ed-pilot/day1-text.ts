/**
 * The Day 1 ED text, composed at send time (ED pilot program 2026-10-16). Pure.
 *
 * The pinned preset text (ED_PILOT_DAY1_SMS, apps/api/src/lib/care-team-sms.ts,
 * pinned by the preset snapshot fixtures) is never edited. Lines are appended
 * when the text goes out:
 *  - `extraLines`: WS-C's one reminder line for the top open safety topic (D13).
 *  - `hoursLine`: WS-F's L26, the hours said once in the first text (D8),
 *    behind ED_SAFETY_OPS.
 * With no lines the text is the pinned text, byte for byte.
 */

/** The Day 1 check-in touchpoint's purpose (scripts/seed-protocol-presets.ts). */
export const ED_DAY1_SMS_PURPOSE = 'ed_day1_checkin_sms';

export interface EdDay1TextOptions {
  /** One short line each (WS-C: at most one reminder). Blank lines are dropped. */
  extraLines?: Array<string | null | undefined>;
  /** L26 (buildEdHoursLine) when ED_SAFETY_OPS is on; null/undefined = none. */
  hoursLine?: string | null;
  /**
   * R1-09 (behind ED_SAFETY_OPS): drop the pinned text's last clause ("and if
   * anything is getting worse, please call us now"), so the text names one
   * place (L26's) instead of stacking "call us" on top of it.
   */
  dropCallUsClause?: boolean;
}

/**
 * The pinned English text (ED_PILOT_DAY1_SMS, apps/api/src/lib/care-team-sms.ts),
 * copied here so this pure module needs no app import; a test pins the two equal.
 */
export const ED_DAY1_SMS_PINNED_EN =
  'Hi, this is your care team following up after your emergency department visit. How are you feeling today? Reply any time with questions \u2014 and if anything is getting worse, please call us now.';

/**
 * R1 final L-09/N-07 (behind ED_SAFETY_OPS at the call site): the same text in
 * Spanish, so a Spanish patient's Day 1 text is Spanish from start to end.
 */
export const ED_DAY1_SMS_ES =
  'Hola, le escribe su equipo de cuidado para dar seguimiento a su visita a la sala de emergencias. \u00bfC\u00f3mo se siente hoy? Responda en cualquier momento si tiene preguntas, y si algo empeora, por favor ll\u00e1menos ahora.';

/** The Day 1 base text in the patient's language; any other template is returned unchanged. */
export function edDay1BaseText(base: string, lang: 'en' | 'es'): string {
  return lang === 'es' && base === ED_DAY1_SMS_PINNED_EN ? ED_DAY1_SMS_ES : base;
}

/** The pinned text's "call us" clause, with whatever joins it (a long dash, a comma), English or Spanish. */
const CALL_US_CLAUSE_RE =
  /\s*(?:\u2014|\u2013|-|,)?\s*(?:and if anything is getting worse, please call us now|y si algo empeora, por favor ll\u00e1menos ahora)\.?\s*$/i;

/** The pinned text without its "call us" clause (unchanged when it has none). */
export function withoutCallUsClause(base: string): string {
  if (!CALL_US_CLAUSE_RE.test(base)) return base;
  const trimmed = base.replace(CALL_US_CLAUSE_RE, '').trimEnd();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

export function composeEdDay1Text(base: string, options: EdDay1TextOptions = {}): string {
  const lines = [...(options.extraLines ?? []), options.hoursLine]
    .map((l) => (typeof l === 'string' ? l.trim() : ''))
    .filter(Boolean);
  const head = options.dropCallUsClause ? withoutCallUsClause(base) : base;
  if (!lines.length) return head;
  return [head.trim(), ...lines].join(' ');
}

export function isEdDay1TextPurpose(purpose: string | null | undefined): boolean {
  return (purpose ?? '').replace(/^manual_/, '') === ED_DAY1_SMS_PURPOSE;
}
