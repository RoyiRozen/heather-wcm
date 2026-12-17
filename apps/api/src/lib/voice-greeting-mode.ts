import { buildScreeningPromptRule } from './carrier-call-screening';
import {
  CARE_COMPANION_OUTBOUND_OPENING_EN,
  CARE_COMPANION_OUTBOUND_OPENING_ES,
  CARE_COMPANION_RETURNING_OPENING_EN,
  CARE_COMPANION_RETURNING_OPENING_ES,
} from '../../../../packages/models/src/language-guidelines';

export type VoiceGreetingMode = 'static' | 'dynamic' | 'caller_first';

const VALID_MODES = new Set<VoiceGreetingMode>(['static', 'dynamic', 'caller_first']);

export function parseVoiceGreetingMode(raw: unknown): VoiceGreetingMode | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const mode = raw.trim() as VoiceGreetingMode;
  return VALID_MODES.has(mode) ? mode : undefined;
}

/**
 * Initiators that represent a SYSTEM/SCHEDULED callback (the patient is expecting
 * us to call and to speak first), as opposed to a cold outbound where the patient
 * answers an unexpected call and we wait for them. For scheduled callbacks,
 * caller-first causes dead air: the patient picks up expecting Heather to talk,
 * Heather waits for the patient, and nobody speaks until the no-input fallback.
 *
 * `protocol_executor` is deliberately NOT here: the HF 42-day protocol call the
 * scheduler fires must be the SAME call the Patient Test Lab launches and tunes
 * (the Test Lab is just a debug lens on the real call, initiatedBy
 * 'Dev Protocol Reviewer' → caller-first). Every cascade call is preceded by a
 * heads-up SMS, so the patient answers expecting it and speaks first; the
 * no-input fallback covers a silent pickup. Keeping the scheduler on caller-first
 * is what makes the real call identical to the tested one.
 */
const SYSTEM_INITIATED_CALLBACK_INITIATORS = new Set([
  'patient_requested_callback',
  'campaign_executor',
  'scheduled_appointment',
]);

export function isSystemInitiatedCallback(initiatedBy?: string | null): boolean {
  if (!initiatedBy) return false;
  return SYSTEM_INITIATED_CALLBACK_INITIATORS.has(initiatedBy.trim());
}

/**
 * Default outbound greeting: wait for the patient to speak first (`caller_first`).
 * Call guidance affects conversation content only, not greeting timing.
 * `static` is legacy (explicit stream param only): Twilio/Cartesia preconnect before the patient speaks.
 * Use explicit `greetingMode=dynamic` on the stream when the assistant should open immediately.
 * VOICE_PRECONNECT_GREETING no longer overrides this — caller-first is the outbound default.
 *
 * EXCEPTION: system/scheduled callbacks (`initiatedBy` in the set above) open with
 * `dynamic` so Heather speaks first — these are calls the patient asked us to make
 * or that a protocol/campaign scheduled, so caller-first would just produce dead air.
 */
export function resolveOutboundVoiceGreetingMode(initiatedBy?: string | null): VoiceGreetingMode {
  if (isSystemInitiatedCallback(initiatedBy)) {
    return 'dynamic';
  }
  return 'caller_first';
}

export function resolveStreamVoiceGreetingMode(params: {
  explicitMode?: unknown;
  direction?: 'inbound' | 'outbound';
}): VoiceGreetingMode {
  const explicit = parseVoiceGreetingMode(params.explicitMode);
  if (explicit) {
    return explicit;
  }
  if (params.direction === 'inbound') {
    return 'dynamic';
  }
  return resolveOutboundVoiceGreetingMode();
}

export function isGreetingAlreadySpoken(mode: VoiceGreetingMode): boolean {
  return mode === 'static';
}

export function isAwaitingCallerFirstTurn(mode: VoiceGreetingMode): boolean {
  return mode === 'caller_first';
}

/** Appended to enriched phase prompts so greeting instructions do not override caller-first. */
export function isValidCallerFirstUtterance(transcript: string): boolean {
  const normalized = transcript
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) {
    return false;
  }
  if (
    /^(hi|hello|hey|good morning|good afternoon|good evening|hola|buenos dias|buenas tardes|yes|yeah|speaking)\b/.test(
      normalized
    )
  ) {
    return true;
  }
  return normalized.length >= 8;
}

export function buildCallerFirstSessionBlock(
  language: 'en' | 'es' = 'en',
  options: {
    isReturningCheckIn?: boolean;
    patientFirstName?: string | null;
    programName?: string | null;
    /**
     * ED-discharge lane (P0-3, Sept 28): script NO opening — the CTP opening
     * ("…Jeanette and Kay, your care managers… since you got home") is HF
     * content, and the ED prompt carries its own GREETING stage. Omitted / 'hf'
     * = today's block, byte for byte.
     */
    protocol?: 'hf' | 'ed_discharge';
  } = {}
): string {
  if (options.protocol === 'ed_discharge') {
    // Screening rule kept, naming no program and no patient (see carrier-call-screening).
    const edScreeningRule = buildScreeningPromptRule(language, { protocol: 'ed_discharge' });
    if (language === 'es') {
      return `=== APERTURA: EL PACIENTE PRIMERO (OBLIGATORIO) ===
No hables hasta que el paciente diga algo primero. Luego abre con la frase de apertura exacta de la etapa de SALUDO (GREETING) de tus instrucciones, una sola vez: di tu nombre y que eres una asistente de cuidado con IA.
Después detente y espera su respuesta. No agregues "si no..." ni ofrezcas volver a llamar en el mismo turno.
${edScreeningRule}`;
    }
    return `=== CALLER-FIRST OPENING (MANDATORY) ===
Do not speak until the patient says something first. Then open with the exact opening line in the GREETING stage of your instructions, once: say your name and that you are an AI care companion.
Then stop and wait for their answer. Do not add "if not..." or offer to call back in the same turn.
${edScreeningRule}`;
  }
  const returning = options.isReturningCheckIn === true;
  // Block 13: carrier/device call screening — announce, then wait for a person.
  const screeningRule = buildScreeningPromptRule(language, {
    patientFirstName: options.patientFirstName,
    programName: options.programName,
  });
  if (language === 'es') {
    const openingEs = returning
      ? CARE_COMPANION_RETURNING_OPENING_ES
      : CARE_COMPANION_OUTBOUND_OPENING_ES;
    return `=== APERTURA: EL PACIENTE PRIMERO (OBLIGATORIO) ===
El paciente está contestando el teléfono. NO hables hasta que diga algo primero (por ejemplo "hola").
Cuando hable, usa exactamente esta apertura una sola vez, luego detente y espera su respuesta:
"${openingEs}"${returning ? '\nYa conoce a este paciente. NO repitas la presentación completa de la primera llamada.' : ''}
${screeningRule}`;
  }
  const opening = returning
    ? CARE_COMPANION_RETURNING_OPENING_EN
    : CARE_COMPANION_OUTBOUND_OPENING_EN;
  return `=== CALLER-FIRST OPENING (MANDATORY) ===
The patient is answering the phone. Do NOT speak until they say something first (for example "hello" or "hi").
When they do, use this exact opening once, then stop and wait for their answer. Do not add "if not..." or offer to call back in the same turn:
"${opening}"${returning ? '\nYou have spoken with this patient before. Do NOT repeat the full first-call introduction.' : ''}
${screeningRule}`;
}
