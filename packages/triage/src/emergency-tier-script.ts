/**
 * The 9-1-1 tier patient-facing script (Block 17, 2026-08-18).
 *
 * ONE place for what Heather says at RED, so the triage tool's verbatim
 * patientMessage, the always-on IMMEDIATE_911_CRITERIA_REFERENCE prompt block,
 * and the zone policy cannot drift apart. See docs/emergency-tier.md §3 — Royi
 * + Brock review this text before it ships anywhere live.
 *
 * Rules the text embodies:
 *  (a) tell them to HANG UP and dial 9-1-1 now (or have someone with them call);
 *      never claim Heather is calling — there is no dispatch integration;
 *  (b) she stays on the line and repeats until they confirm they are hanging up
 *      to call, or they hang up (server-enforced in validateEndConversation);
 *  (c) the page fires (the {destination} clause is TRUE because it does);
 *  (d) never offer a transfer.
 */
export type EmergencyScriptOptions = { destinationLabel?: string | null };

const DEFAULT_DEST = { en: 'your care team', es: 'su equipo de cuidado' };

export function buildEmergency911Instruction(language: 'en' | 'es', options: EmergencyScriptOptions = {}): string {
  const dest = options.destinationLabel?.trim() || DEFAULT_DEST[language];
  return language === 'es'
    ? `Esto suena como una emergencia médica. Necesito que cuelgue y llame al nueve-uno-uno ahora mismo — o que alguien que esté con usted haga la llamada. No maneje usted. Yo no puedo hacer esa llamada por usted, así que usted o alguien ahí tiene que hacerla. Estoy avisando a ${dest} ahora mismo. Me quedo en la línea hasta que me diga que va a colgar para llamar.`
    : `This sounds like a medical emergency. I need you to hang up and call nine-one-one right now — or have someone with you make the call. Don't drive yourself. I can't place that call for you, so you or someone there needs to do it. I'm alerting ${dest} right now. I'll stay on the line until you tell me you're hanging up to call.`;
}

export function buildEmergency911Repeat(language: 'en' | 'es'): string {
  return language === 'es'
    ? '¿Puede colgar y llamar al nueve-uno-uno ahora, o alguien con usted está llamando?'
    : 'Are you able to hang up and call nine-one-one now, or is someone with you calling?';
}

/** Phrases Heather must never say at this tier — pinned by tests. */
export const EMERGENCY_FORBIDDEN_CLAIMS: RegExp[] = [
  /\bI(?:'m| am) calling (?:9-?1-?1|nine-one-one|an ambulance|911)\b/i,
  /\bI(?:'ve| have) called\b/i,
  /\bhelp is on (?:the|its) way\b/i,
  /\blet me (?:connect|transfer) you\b/i,
  /\bI(?:'ll| will) (?:call|dial) (?:9-?1-?1|nine-one-one|911) for you\b/i,
];

export function violatesEmergencyClaims(text: string): boolean {
  return EMERGENCY_FORBIDDEN_CLAIMS.some((re) => re.test(text));
}
