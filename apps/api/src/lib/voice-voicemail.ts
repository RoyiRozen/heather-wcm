import {
  shouldSkipAmd,
  type AmdSkipDecision,
  type AmdSkipPatient,
  type AmdSkipEnv,
} from '../../../../packages/common/src/amd-skip';

export type VoicemailAction = 'leave_message' | 'hangup';

type VoicemailLanguage = 'en' | 'es';

const DEFAULT_VOICEMAIL_ACTION: VoicemailAction = 'leave_message';

export function isMachineAnsweredBy(answeredBy: unknown): boolean {
  if (typeof answeredBy !== 'string') {
    return false;
  }

  const normalized = answeredBy.trim().toLowerCase();
  return normalized.startsWith('machine') || normalized === 'fax';
}

/**
 * Whether an AMD machine verdict should replace the live call with voicemail
 * and count the attempt as not reached.
 *
 * A recorded turn still wins (Block 8). An allowlisted test number, or a
 * marked test patient with `AMD_SKIP_TEST_PATIENTS` on, never takes this path.
 * The outbound-call-status webhook uses this for both the redirect and the
 * reached/not-reached override.
 */
export function shouldTreatMachineAsVoicemail(params: {
  answeredBy: unknown;
  totalTurns: number;
  toNumber?: string | null;
  patient?: AmdSkipPatient | null;
  env?: AmdSkipEnv;
  /**
   * A decision already resolved with the org slug loaded. When set, it is the
   * skip. Callers that only have the dialed number pass `toNumber` instead.
   */
  amdSkip?: AmdSkipDecision | null;
}): boolean {
  const decision =
    params.amdSkip ??
    shouldSkipAmd({
      toNumber: params.toNumber,
      patient: params.patient,
      env: params.env,
    });
  if (decision.skip) return false;
  return isMachineAnsweredBy(params.answeredBy) && params.totalTurns === 0;
}

export function resolveVoicemailAction(raw: unknown): VoicemailAction {
  return raw === 'hangup' ? 'hangup' : DEFAULT_VOICEMAIL_ACTION;
}

export function buildVoicemailTwiml(params?: {
  action?: VoicemailAction;
  callbackNumber?: string | null;
  language?: VoicemailLanguage;
  /**
   * 'clinical' (default): pilot/provider patients — WCM-approved message,
   * unchanged. 'individual': B2C plan (v2 copy, P1 task 18) — warm identity,
   * retry expectation, callback line, 911 guidance, no PHI/condition details.
   * COPY REVIEW: individual variant requires Dr. Daniels' sign-off (launch gate).
   */
  audience?: 'clinical' | 'individual';
}): string {
  const action = params?.action ?? DEFAULT_VOICEMAIL_ACTION;

  if (action === 'hangup') {
    return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Hangup/>
</Response>`;
  }

  const language = params?.language === 'es' ? 'es' : 'en';
  const callbackNumber = buildCallbackPhrase(params?.callbackNumber, language);

  let message: string;
  if (params?.audience === 'individual') {
    message =
      language === 'es'
        ? `Hola, soy Heather, su companera de cuidado de MedComm. Lamento no encontrarle. Volvere a llamar pronto. ${callbackNumber} Puede llamarme a cualquier hora, de dia o de noche. Si cree que es una emergencia, llame al nueve uno uno. Hasta pronto. Adios.`
        : `Hi, it's Heather, your care companion from MedComm. Sorry I missed you. I'll try you again soon. ${callbackNumber} You can call me any time, day or night. If you think this may be an emergency, please call nine one one. Talk soon. Goodbye.`;
  } else {
    message =
      language === 'es'
        ? `Hola, soy Heather, una asistente de cuidado de inteligencia artificial de Weill Cornell Medicine, llamando de parte de su equipo de cuidado. ${callbackNumber} Gracias. Adios.`
        : `Hello, this is Heather, an AI care companion from Weill Cornell Medicine calling on behalf of your care team. ${callbackNumber} Thank you. Goodbye.`;
  }

  // Use Amazon Polly *neural* voices — the standard voices sound robotic. Match
  // the message language so a Spanish message is spoken by a native voice, and
  // slow the rate slightly so the callback digits are easy to write down.
  const voice = language === 'es' ? 'Polly.Lupe-Neural' : 'Polly.Joanna-Neural';

  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="${voice}"><prosody rate="95%">${escapeTwiml(message)}</prosody></Say>
  <Hangup/>
</Response>`;
}

/**
 * ED pilot program (F17, D16, behind ED_SAFETY_OPS): the ED voicemail.
 *  - 'in_ed': the RA-started in-ED session hangs up with no message.
 *  - 'at_home': L22, no health detail and no "please call us back" (the
 *    caller id is the number; the patient is asked to save it).
 * Other lanes keep buildVoicemailTwiml and resolveVoicemailAction exactly.
 */
export function buildEdVoicemailTwiml(params: {
  kind: 'in_ed' | 'at_home';
  /** L22 text (packages/triage/src/ed-pilot/safety-texts.ts buildEdVoicemailMessage). */
  message?: string;
  language?: VoicemailLanguage;
}): string {
  if (params.kind === 'in_ed' || !params.message?.trim()) {
    return buildVoicemailTwiml({ action: 'hangup' });
  }
  const voice = params.language === 'es' ? 'Polly.Lupe-Neural' : 'Polly.Joanna-Neural';
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="${voice}"><prosody rate="95%">${escapeTwiml(params.message.trim())}</prosody></Say>
  <Hangup/>
</Response>`;
}

function buildCallbackPhrase(
  callbackNumber: string | null | undefined,
  language: VoicemailLanguage
): string {
  const spokenNumber = toSpeakablePhoneNumber(callbackNumber);
  if (spokenNumber) {
    return language === 'es'
      ? `Por favor, devuelvanos la llamada al ${spokenNumber}.`
      : `Please call us back at ${spokenNumber}.`;
  }

  return language === 'es'
    ? 'Por favor, devuelvanos la llamada al numero de su equipo de cuidado.'
    : 'Please call us back at the number for your care team.';
}

function toSpeakablePhoneNumber(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }

  const digits = value.replace(/[^\d]/g, '');
  if (!digits) {
    return null;
  }

  return digits.split('').join(' ');
}

function escapeTwiml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}
