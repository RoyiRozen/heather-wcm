/**
 * CareTeamReferencePolicy (CTP #3 Block 1.2, 2026-08-23).
 *
 * Clinical decision from the CTP care managers (Aug 21): Heather may say she is
 * "working with Jeanette and Kay, your care managers" in the GREETING (that
 * builds trust), but every commitment about a clinical follow-up must say
 * "Kay, Jeanette, and your care team" and must never promise that a named
 * person will personally call. Kay: "We're a consult. We're not the main
 * drivers... I don't want that to sell ownership." Jeanette: "If we don't
 * follow up, it's like, Jeanette and Kay said they'll follow up and no one
 * called me back." The only place names may appear in a commitment is CTP
 * visits and calls: "if you want a visit or just want to talk to them, you can
 * reach Kay and Jeanette."
 *
 * One policy, used by the prompt blocks AND the escalation tool results, so
 * the wording cannot drift apart. Escalation-destination resolution (who is
 * actually notified, org + route + admin overrides) stays in
 * escalation-destination-label.ts; this module owns HOW a follow-up commitment
 * is phrased.
 */

export type PolicyLanguage = 'en' | 'es';

export const DEFAULT_COMMITMENT_LABEL = {
  en: 'your care team',
  es: 'su equipo de cuidado',
} as const;

/**
 * The commitment label: always "your care team", never a named person.
 *
 * REVERSED 2026-08-25 (Royi, liability). This previously returned "Kay,
 * Jeanette, and your care team" — names listed, then the team — on the CTP
 * Aug 21 reasoning that naming builds trust as long as no individual is
 * personally on the hook. That addressed OWNERSHIP but still put named
 * clinicians into an escalation, which is the liability exposure: an alert is
 * the one moment a name must not be attached to a clinical promise.
 *
 * Names remain allowed where they carry no clinical commitment — the greeting
 * ("I work with Jeanette and Kay, your care managers") and answering a direct
 * question — which is why `escalationGreetingLabel` (label.en/.es) is
 * untouched. Only the COMMITMENT form is stripped.
 *
 * `names` is retained in the signature so existing call sites and admin
 * overrides keep compiling; it is deliberately unused.
 */
export function commitmentLabelFromNames(
  _names: string[],
  language: PolicyLanguage
): string {
  return DEFAULT_COMMITMENT_LABEL[language];
}

/**
 * The follow-up commitment sentence spoken after an escalation is recorded.
 * The follow-up is always owned by "your care team" — never by a named person.
 * `includeNumberCheck` exists for Block 1.4 (confirm the callback number at
 * most once per call); default true preserves current behavior.
 */
export function buildFollowUpCommitmentSentence(
  language: PolicyLanguage,
  commitmentLabel?: string | null,
  options: { includeNumberCheck?: boolean } = {}
): string {
  const label = commitmentLabel?.trim() || DEFAULT_COMMITMENT_LABEL[language];
  const includeNumberCheck = options.includeNumberCheck ?? true;
  if (language === 'es') {
    const base = `He avisado a ${label}. Su equipo de atención le dará seguimiento`;
    return includeNumberCheck
      ? `${base} — ¿este es el número correcto para que le llamen?`
      : `${base}.`;
  }
  const base = `I've notified ${label}. Your care team will follow up with you`;
  return includeNumberCheck ? `${base} — is this the right number for them?` : `${base}.`;
}

/**
 * The ED-discharge acknowledgement (Oct 15, 2026, Royi's Day-7 test call: "I'm
 * notifying the care team and they'll reach out"). On the ED lane nobody is
 * committed to call the patient back, so the sentence says the concern was
 * noted and hands the next step to the PATIENT: their doctor's office today
 * (urgent) or 9-1-1 (emergency). No callback promise and no "is this the right
 * number for them?". Spoken, so no em dashes.
 */
export function buildOwnDoctorAcknowledgement(
  language: PolicyLanguage,
  label?: string | null,
  level: 'urgent' | 'emergency' = 'urgent',
  options: {
    /**
     * ED_WHERE_TO_GO (WS-B): the where-to-go resolver's line for the reported
     * sign and the patient's conditions (go back to the emergency department
     * now, call 911, the ED follow-up office, or in the ED "tell your nurse or
     * doctor"). Replaces the fixed next step. Omitted = today's sentence.
     */
    destinationLine?: string;
    /**
     * ED_WHERE_TO_GO fix round (R1-09): no place at all (the overdose alert after
     * L17: Heather already named Poison Control, or the emergency department if
     * they chose it, and a second place breaks the one-instruction rule).
     */
    noPlace?: boolean;
  } = {}
): string {
  const who = label?.trim() || DEFAULT_COMMITMENT_LABEL[language];
  if (options.noPlace) return language === 'es' ? `Ya lo anoté para ${who}.` : `I've made a note of this for ${who}.`;
  const line = options.destinationLine?.trim();
  if (line) {
    return language === 'es'
      ? `Ya lo anoté para ${who}, pero por favor no espere a nadie. ${line}`
      : `I've made a note of this for ${who}, but please don't wait on anyone. ${line}`;
  }
  if (language === 'es') {
    return level === 'emergency'
      ? `Ya lo anoté para ${who}, pero por favor no espere a nadie: llame al nueve-uno-uno ahora.`
      : `Ya lo anoté para ${who}, pero por favor no espere a nadie: llame hoy mismo al consultorio de su médico por esto.`;
  }
  return level === 'emergency'
    ? `I've made a note of this for ${who}, but please don't wait on anyone: call nine-one-one now.`
    : `I've made a note of this for ${who}, but please don't wait on anyone: call your doctor's office about it today.`;
}

/**
 * The regression net for this policy: a commitment that makes a named person
 * personally responsible ("Kay will call you back", "Jeanette is going to
 * reach out"). Used by tests and the transcript lint.
 *
 * Two things must NOT match, which is why the span between the name and the
 * promise excludes any mention of the team:
 *   - greeting-style mentions ("working with Jeanette and Kay, your care
 *     managers") — no promise verb follows;
 *   - the APPROVED commitment ("Kay, Jeanette, and your care team will follow
 *     up") — the team owns the follow-up, which is the whole point.
 * `(?:care team|equipo)` inside the gap is therefore a hard exclusion.
 */
/**
 * A care-manager name inside an ESCALATION sentence (2026-08-25, liability).
 *
 * Distinct from NAMED_PERSON_COMMITMENT_PATTERN, which only catches personal
 * OWNERSHIP ("Kay will call you"). This catches the name appearing at all in
 * the moment an alert is announced — "I've let Jeanette and Kay know", which
 * is the exact wording that prompted the rule and which the ownership pattern
 * does not match (no promise verb follows).
 *
 * Greeting-style mentions are unaffected: they carry no alert verb.
 */
export const NAMED_PERSON_IN_ESCALATION_PATTERN =
  /\b(?:let|told|notified|alerted|informed|messaged|paged|avis[ée]|notifiqu[ée])\b[^.]{0,40}?\b(?:Kay|Jeanette|Janet)\b|\b(?:Kay|Jeanette|Janet)\b[^.]{0,30}?\b(?:know|has been notified|have been notified|been alerted)\b/i;

export const NAMED_PERSON_COMMITMENT_PATTERN =
  /\b(?:Kay|Jeanette|Janet)\b(?:(?!care team|equipo)[^.]){0,40}?\b(?:will|is going to|va a|le va a)\b[^.]{0,20}?\b(?:call|follow up|reach out|get back|visit|text|llamar|contactar|visitar)/i;

/** The three policy lines, for callers that want the object form from the plan. */
export const CareTeamReferencePolicy = {
  /** Greeting: names allowed — "working with Jeanette and Kay, your care managers". */
  greetingLine(names: string[], language: PolicyLanguage): string {
    const clean = names.map((n) => n.trim()).filter(Boolean);
    if (language === 'es') {
      return clean.length
        ? `trabajo con ${clean.join(' y ')}, sus coordinadoras de cuidado`
        : 'trabajo con su equipo de cuidado';
    }
    return clean.length
      ? `working with ${clean.join(' and ')}, your care managers`
      : 'working with your care team';
  },
  /** Commitment: always "your care team will follow up" — never any name (2026-08-25). */
  commitmentLine(names: string[], language: PolicyLanguage): string {
    const label = commitmentLabelFromNames(names, language);
    return language === 'es'
      ? `${label} le dará seguimiento`
      : `${label} will follow up`;
  },
  /** CTP visits/calls: names allowed. */
  visitLine(names: string[], language: PolicyLanguage): string {
    const clean = names.map((n) => n.trim()).filter(Boolean);
    if (clean.length === 0) {
      return language === 'es'
        ? 'puede pedir una visita a su equipo de cuidado'
        : 'you can ask your care team for a visit';
    }
    return language === 'es'
      ? `si quiere una visita o hablar con ellas, puede comunicarse con ${clean.join(' y ')}`
      : `if you want a visit or just want to talk to them, you can reach ${clean.join(' and ')}`;
  },
};
