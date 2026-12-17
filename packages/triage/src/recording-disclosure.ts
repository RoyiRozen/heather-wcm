/**
 * "This call is recorded": the one sentence Heather owes a patient on a recorded
 * phone call (architecture review, Nov 13, 2026: calls were recorded from the
 * moment the patient answered and nobody said so).
 *
 * Demo first. It applies only to patients whose organization is on
 * RECORDING_DISCLOSURE_ORG_SLUGS (default: demo, clinical-studio). For every
 * other organization nothing here is added, so prompts, texts and TwiML stay
 * byte-identical. Study sites turn on after Brock, Nadine and the IRB question
 * are settled; the wording below is unreviewed until then.
 *
 * Pure: wording, the org list, the prompt blocks, and "did she say it".
 */

export const RECORDING_DISCLOSURE_VERSION = 'v1-2026-11-22-unreviewed';

/** Stored on the `consents` row written when the disclosure was actually delivered. */
export const RECORDING_DISCLOSURE_CONSENT_TYPE = 'call_recording_disclosed';

export type DisclosureLanguage = 'en' | 'es';

const SPOKEN: Record<DisclosureLanguage, string> = {
  en: 'This call is recorded for your care team.',
  es: 'Esta llamada se graba para su equipo de atención.',
};

const WELCOME: Record<DisclosureLanguage, string> = {
  en: 'Calls with Heather are recorded for your care team.',
  es: 'Las llamadas con Heather se graban para su equipo de atención.',
};

const DEFAULT_ORG_SLUGS = ['demo', 'clinical-studio'];

export function disclosureLanguage(value: string | null | undefined): DisclosureLanguage {
  const v = String(value ?? '').trim().toLowerCase();
  return v === 'es' || v.startsWith('es-') || v === 'spanish' || v === 'español' ? 'es' : 'en';
}

export function recordingDisclosureLine(language: DisclosureLanguage = 'en'): string {
  return SPOKEN[language];
}

export function recordingDisclosureWelcomeLine(language: DisclosureLanguage = 'en'): string {
  return WELCOME[language];
}

/** Org slugs with the disclosure on. Unset = the default list; set but empty = nobody. */
export function recordingDisclosureOrgSlugs(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const raw = env.RECORDING_DISCLOSURE_ORG_SLUGS;
  const list = raw === undefined ? DEFAULT_ORG_SLUGS : raw.split(',');
  return new Set(list.map((s) => s.trim().toLowerCase()).filter(Boolean));
}

export function isRecordingDisclosureOrg(
  orgSlug: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (!orgSlug) return false;
  return recordingDisclosureOrgSlugs(env).has(orgSlug.trim().toLowerCase());
}

/**
 * Append the instruction to say the line. `opening` rides the first prompt of
 * the call; `session` rides the full prompt that replaces it once the chart is
 * loaded (that swap can land before the patient has said hello, so both carry
 * it and both say "once"). `on` false or absent returns the input unchanged.
 */
export function withRecordingDisclosurePrompt(
  instructions: string,
  disclosure: { language: DisclosureLanguage } | null | undefined,
  stage: 'opening' | 'session'
): string {
  if (!disclosure) return instructions;
  const line = recordingDisclosureLine(disclosure.language);
  const when =
    stage === 'opening'
      ? 'Right after you say who you are, and before your first question, say this sentence exactly:'
      : 'If you have not yet said it on this call, say this sentence exactly, at the start of your next turn:';
  return [
    instructions,
    '',
    'RECORDING DISCLOSURE (required on this call):',
    `${when} "${line}"`,
    'Say it once. Do not rephrase it, and never repeat it later in the call.',
    'If the patient asks about it: calls are recorded so their care team can review them, you cannot turn the recording off, and they may end the call at any time.',
  ].join('\n');
}

function normalize(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** True when Heather's words contain the disclosure sentence (either language). */
export function saidRecordingDisclosure(text: string | null | undefined): boolean {
  if (!text) return false;
  const heard = normalize(text);
  return (Object.values(SPOKEN) as string[]).some((line) => heard.includes(normalize(line)));
}
