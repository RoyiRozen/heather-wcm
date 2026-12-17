/**
 * Who, exactly, did Heather notify? (Block 15, 2026-08-18)
 *
 * Radhika (Aug 14): "I'll tell your care team" is too vague — low-health-
 * literacy patients think their PCP is being messaged ("I'm absolutely not in
 * touch with your primary care doctor"). Every escalation confirmation now
 * names the REAL destination for this patient.
 *
 * Resolution is per ORG + per ROUTE, because CTP and the WCM ED are the same
 * organisation (`wcm-ctp` is a legacy slug of `wcm`): HF-route patients are the
 * CTP care managers' patients; general-route (ED discharge) patients belong to
 * the ED follow-up team. Admins can override any label in system_settings:
 *   escalation_destination_label:<orgSlug>:<route>:<en|es>
 *   escalation_destination_label:<orgSlug>:<en|es>
 * Code defaults below apply when nothing is set. The default default is the
 * old generic "your care team", so orgs we have not configured are unchanged.
 *
 * Rule carried in the prompt block: never imply the primary care doctor was
 * contacted unless the label itself names them.
 */
import { createLogger } from '../../common/src/logger';
import {
  buildFollowUpCommitmentSentence,
  buildOwnDoctorAcknowledgement,
  commitmentLabelFromNames,
} from './care-team-reference';

const logger = createLogger('escalation-destination-label');

/**
 * `en`/`es` name WHO is actually notified (Radhika's transparency ask —
 * greeting-style, names allowed). `commitmentEn`/`commitmentEs` are the
 * CareTeamReferencePolicy form used in every follow-up COMMITMENT (CTP #3
 * Block 1.2): "Kay, Jeanette, and your care team" — names listed, then the
 * team, so no named person is ever personally on the hook. Optional so every
 * existing `.en`/`.es` consumer keeps working; builders fall back to
 * "your care team".
 */
export type DestinationLabel = {
  en: string;
  es: string;
  commitmentEn?: string;
  commitmentEs?: string;
};
export type ConditionRouteKey = 'hf' | 'general' | string | null | undefined;

export const DEFAULT_DESTINATION_LABEL: DestinationLabel = {
  en: 'your care team',
  es: 'su equipo de cuidado',
};

/** Code defaults per org slug (+ route). Admin overrides in system_settings win. */
const ORG_DEFAULTS: Record<string, Partial<Record<'hf' | 'general' | 'default', DestinationLabel>>> = {
  wcm: {
    hf: {
      en: 'Jeanette and Kay, your care managers',
      es: 'Jeanette y Kay, sus gestoras de cuidado',
      // Agreed wording, CTP session #3 (Aug 21): commitments never sell
      // personal ownership — "Kay, Jeanette, and your care team".
      commitmentEn: commitmentLabelFromNames(['Kay', 'Jeanette'], 'en'),
      commitmentEs: commitmentLabelFromNames(['Kay', 'Jeanette'], 'es'),
    },
    general: {
      en: "the emergency department's follow-up team",
      es: 'el equipo de seguimiento del departamento de emergencias',
    },
    default: {
      en: "the emergency department's follow-up team",
      es: 'el equipo de seguimiento del departamento de emergencias',
    },
  },
  // Clinical Studio: reviewers score the wording real patients hear, so the
  // studio org mirrors the CTP pilot's labels rather than falling through to
  // the generic "your care team" — the vague phrasing Block 15 was built to
  // eliminate. Keep in step with `wcm` above if those names change.
  'clinical-studio': {
    hf: {
      en: 'Jeanette and Kay, your care managers',
      es: 'Jeanette y Kay, sus gestoras de cuidado',
      commitmentEn: commitmentLabelFromNames(['Kay', 'Jeanette'], 'en'),
      commitmentEs: commitmentLabelFromNames(['Kay', 'Jeanette'], 'es'),
    },
    default: {
      en: 'Jeanette and Kay, your care managers',
      es: 'Jeanette y Kay, sus gestoras de cuidado',
      commitmentEn: commitmentLabelFromNames(['Kay', 'Jeanette'], 'en'),
      commitmentEs: commitmentLabelFromNames(['Kay', 'Jeanette'], 'es'),
    },
  },
  // Legacy slug still seen on some rows.
  'wcm-ctp': {
    default: {
      en: 'Jeanette and Kay, your care managers',
      es: 'Jeanette y Kay, sus gestoras de cuidado',
      commitmentEn: commitmentLabelFromNames(['Kay', 'Jeanette'], 'en'),
      commitmentEs: commitmentLabelFromNames(['Kay', 'Jeanette'], 'es'),
    },
  },
};

/** Pure resolver — code defaults only. Exported for tests and for callers with no DB. */
export function resolveEscalationDestinationLabel(input: {
  orgSlug?: string | null;
  conditionRoute?: ConditionRouteKey;
  overrides?: Partial<
    Record<'en' | 'es' | 'commitmentEn' | 'commitmentEs', string | null | undefined>
  >;
}): DestinationLabel {
  const slug = (input.orgSlug ?? '').trim().toLowerCase();
  const route = (input.conditionRoute ?? '').trim().toLowerCase();
  const org = ORG_DEFAULTS[slug];
  const fromDefaults =
    (org && route && (org as any)[route]) || org?.default || DEFAULT_DESTINATION_LABEL;
  return {
    en: input.overrides?.en?.trim() || fromDefaults.en,
    es: input.overrides?.es?.trim() || fromDefaults.es,
    // Commitment form (Block 1.2): admin override wins, then the org default,
    // then the generic team. An admin-overridden DESTINATION label does not
    // change the commitment — the two are separate settings on purpose.
    commitmentEn: input.overrides?.commitmentEn?.trim() || fromDefaults.commitmentEn,
    commitmentEs: input.overrides?.commitmentEs?.trim() || fromDefaults.commitmentEs,
  };
}

/** Async resolver: patient → org slug + route + system_settings overrides. */
export async function loadEscalationDestinationLabelForPatient(patientId: string): Promise<DestinationLabel> {
  try {
    const { patientRepository } = await import('../../storage/src/repositories/patient-repository');
    const patient = await patientRepository.findById(patientId);
    if (!patient) return DEFAULT_DESTINATION_LABEL;
    let orgSlug: string | null = null;
    if (patient.organizationId) {
      const { organizationRepository } = await import('../../storage/src/repositories/organization-repository');
      const org = await organizationRepository.getById(patient.organizationId);
      orgSlug = org?.slug ?? null;
    }
    const overrides: Partial<
      Record<'en' | 'es' | 'commitmentEn' | 'commitmentEs', string | null>
    > = {};
    if (orgSlug) {
      const { systemSettingsRepository } = await import('../../storage/src/repositories/system-settings-repository');
      const route = (patient.conditionRoute ?? '').toString();
      for (const lang of ['en', 'es'] as const) {
        overrides[lang] =
          (route && (await systemSettingsRepository.get(`escalation_destination_label:${orgSlug}:${route}:${lang}`))) ||
          (await systemSettingsRepository.get(`escalation_destination_label:${orgSlug}:${lang}`)) ||
          null;
        // Commitment override (Block 1.2): escalation_commitment_label:* keys.
        const commitmentKey = lang === 'en' ? 'commitmentEn' : 'commitmentEs';
        overrides[commitmentKey] =
          (route && (await systemSettingsRepository.get(`escalation_commitment_label:${orgSlug}:${route}:${lang}`))) ||
          (await systemSettingsRepository.get(`escalation_commitment_label:${orgSlug}:${lang}`)) ||
          null;
      }
    }
    return resolveEscalationDestinationLabel({ orgSlug, conditionRoute: patient.conditionRoute, overrides });
  } catch (error) {
    logger.warn('Failed to resolve escalation destination label; using generic', {
      patientId,
      error: error instanceof Error ? error.message : String(error),
    });
    return DEFAULT_DESTINATION_LABEL;
  }
}

/** Generic/function words that never identify a destination on their own. */
const LABEL_STOP_WORDS = new Set([
  'your', 'their', 'the', 'and', 'with', 'from', 'that', 'this', 'team', 'care',
  'su', 'sus', 'el', 'la', 'los', 'las', 'del', 'de', 'equipo', 'cuidado',
]);

/** The distinctive words of a destination label ("Jeanette", "Kay", "managers", "emergency", …). */
export function destinationLabelWords(label: DestinationLabel | string): string[] {
  const values = typeof label === 'string' ? [label] : [label.en, label.es];
  const words = new Set<string>();
  for (const value of values) {
    for (const raw of value.split(/[^\p{L}'’-]+/u)) {
      const word = raw.replace(/^['’-]+|['’s-]+$/g, '');
      if (word.length >= 3 && !LABEL_STOP_WORDS.has(word.toLowerCase())) {
        words.add(word);
      }
    }
  }
  return [...words];
}

/**
 * Did this assistant turn name the escalation destination? Matches the
 * generic phrases OR any distinctive word of the resolved label. The ack
 * dedupe in realtime keys on this — before 2026-08-20 it matched only
 * /care team/i, which Block 15 labels ("Jeanette and Kay, your care
 * managers") never contain, so the alert line was re-announced every turn.
 */
export function mentionsEscalationDestination(
  fullText: string,
  label?: DestinationLabel | string | null
): boolean {
  const text = fullText || '';
  if (!text.trim()) return false;
  if (/\bcare team\b|\bcare managers?\b|\bequipo de cuidado\b|\bgestoras? de cuidado\b/i.test(text)) {
    return true;
  }
  if (!label) return false;
  return destinationLabelWords(label).some((word) =>
    new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'iu').test(text)
  );
}

/**
 * The confirmation sentence. CTP #3 Block 1.2: it names the COMMITMENT form
 * ("Kay, Jeanette, and your care team") and the follow-up is owned by "your
 * care team" — never "someone", never a named person alone.
 */
export function buildEscalationAcknowledgement(language: 'en' | 'es', label: DestinationLabel): string {
  const commitment =
    language === 'es'
      ? (label.commitmentEs?.trim() || label.es)
      : (label.commitmentEn?.trim() || label.en);
  return buildFollowUpCommitmentSentence(language, commitment);
}

/**
 * Prompt block appended to every phase: names the destination and forbids
 * implying the PCP was contacted. Overrides the generic "care team" wording
 * wherever the base prompt uses it.
 */
export function buildEscalationDestinationBlock(
  language: 'en' | 'es',
  label: DestinationLabel,
  options?: {
    /**
     * ED-discharge lane (P0-3, Sept 28): drop the two CTP lines (the Kay /
     * Jeanette care-manager naming rule and the program home-visit exception)
     * that reached every ED call. Omitted = today's block, byte for byte.
     */
    protocol?: 'hf' | 'ed_discharge';
    /**
     * ED_WHERE_TO_GO (WS-B): the alert result's speakToPatient names where to
     * go for the reported sign (the where-to-go resolver), so the block points
     * to it instead of quoting the fixed "call your doctor's office about it
     * today" line. ED lane only. Omitted = today's block, byte for byte.
     */
    whereToGo?: boolean;
  }
): string {
  const ack = buildEscalationAcknowledgement(language, label);
  const namesPcp = /\b(primary care|pcp|médico de cabecera|médico primario)\b/i.test(language === 'es' ? label.es : label.en);
  if (options?.protocol === 'ed_discharge') {
    // Oct 15, 2026 (Royi's Day-7 test call): on the ED lane nobody is
    // committed to call the patient back. The sentence hands the next step to
    // the patient, and the callback-number check is gone.
    const commitment =
      language === 'es' ? label.commitmentEs?.trim() || label.es : label.commitmentEn?.trim() || label.en;
    const edAck = buildOwnDoctorAcknowledgement(language, commitment, 'urgent');
    if (options.whereToGo) {
      return language === 'es'
        ? [
            '=== A QUIÉN SE AVISA CUANDO ESCALA ===',
            '- Cuando el sistema confirme que se creó una alerta, diga una vez, con esas mismas palabras, la frase que trae el resultado de la herramienta en speakToPatient: dice a dónde ir por esta señal (para una señal de su lista, volver a la sala de emergencias ahora; para una emergencia, la frase del 911).',
            namesPcp
              ? '- El destino nombra al médico de cabecera, así que puede decir que se le avisó.'
              : '- NUNCA diga ni dé a entender que se avisó a su médico de cabecera o de atención primaria; no es así. Si el paciente pregunta, sea claro: la alerta va a su equipo de atención, no a su médico de cabecera.',
            '- NUNCA diga ni dé a entender que alguien (una persona, un proveedor o el equipo de atención) le va a llamar, escribir, contactar o dar seguimiento. Nunca pregunte si este es el número correcto para que le llamen. El siguiente paso es del paciente: ir a donde dice el resultado.',
            "- Dígalo en cuanto la herramienta reporte created, duplicate_existing o pending. Solo un resultado con status 'error' significa que la alerta no se envió.",
          ].join('\n')
        : [
            '=== WHO GETS NOTIFIED WHEN YOU ESCALATE ===',
            '- When the tool confirms an alert was created, say once, in its own words, the sentence in the tool result\'s speakToPatient: it names where to go for this sign (for a sign on their list, back to the emergency department now; for an emergency, the 911 sentence).',
            namesPcp
              ? '- The destination names the primary care doctor, so you may say they were notified.'
              : '- NEVER say or imply their primary care doctor or PCP was contacted; they were not. If the patient asks, be plain: the alert goes to their care team, not to their primary care doctor.',
            '- NEVER say or imply that anyone (a person, a provider, or the care team) will call, text, reach out, or follow up with them. Never ask whether this is the right number to reach them on. The next step is theirs: going where the result says.',
            "- Say it once the tool reports created, duplicate_existing, or pending. Only a result with status 'error' means the alert did not go through.",
          ].join('\n');
    }
    if (language === 'es') {
      return [
        '=== A QUIÉN SE AVISA CUANDO ESCALA ===',
        `- Cuando el sistema confirme que se creó una alerta, diga exactamente: "${edAck}" (para una emergencia, el resultado de la herramienta le da la frase del 911).`,
        namesPcp
          ? '- El destino nombra al médico de cabecera, así que puede decir que se le avisó.'
          : '- NUNCA diga ni dé a entender que se avisó a su médico de cabecera / de atención primaria — no es así. Si el paciente pregunta, sea claro: la alerta va a su equipo de atención, no a su médico de cabecera.',
        '- NUNCA diga ni dé a entender que alguien (una persona, un proveedor o el equipo de atención) le va a llamar, escribir, contactar o dar seguimiento. Nunca pregunte si este es el número correcto para que le llamen. El siguiente paso es del paciente: llamar al consultorio de su médico (CUANDO NECESITA A SU MÉDICO).',
        "- Dígalo en cuanto la herramienta reporte created, duplicate_existing o pending. Solo un resultado con status 'error' significa que la alerta no se envió.",
      ].join('\n');
    }
    return [
      '=== WHO GETS NOTIFIED WHEN YOU ESCALATE ===',
      `- When the tool confirms an alert was created, say exactly: "${edAck}" (for an emergency, the tool result gives you the 911 sentence).`,
      namesPcp
        ? '- The destination names the primary care doctor, so you may say they were notified.'
        : '- NEVER say or imply their primary care doctor / PCP was contacted — they were not. If the patient asks, be plain: the alert goes to their care team, not to their primary care doctor.',
      '- NEVER say or imply that anyone (a person, a provider, or the care team) will call, text, reach out, or follow up with them. Never ask whether this is the right number to reach them on. The next step is theirs: calling their doctor\'s office (WHEN THEY NEED A DOCTOR).',
      "- Say it once the tool reports created, duplicate_existing, or pending. Only a result with status 'error' means the alert did not go through.",
    ].join('\n');
  }
  if (language === 'es') {
    return [
      '=== A QUIÉN SE AVISA CUANDO ESCALA ===',
      `- Cuando el sistema confirme que se creó una alerta, diga exactamente: "${ack}"`,
      '- NUNCA nombre a una gestora (Kay, Jeanette) al escalar ni al prometer seguimiento. En ese momento diga siempre "su equipo de atención", sin nombres. Los nombres solo valen al presentarse o si el paciente pregunta directamente quiénes son sus gestoras.',
      namesPcp
        ? '- El destino nombra al médico de cabecera, así que puede decir que se le avisó.'
        : '- NUNCA diga ni dé a entender que se avisó a su médico de cabecera / de atención primaria — no es así. Si el paciente pregunta, sea claro: la alerta va a su equipo de atención, no a su médico de cabecera.',
      '- NUNCA diga que una persona específica va a llamar, escribir o visitar al paciente por un tema médico. El seguimiento siempre es de "su equipo de atención". Solo puede nombrar a una gestora si el paciente pregunta quiénes son, o al coordinar una visita no clínica del programa — nunca como parte de una alerta ni de una promesa de seguimiento clínico.',
      '- Confirme el número de devolución de llamada como MÁXIMO UNA VEZ por llamada. Si ya preguntó si ese es el número correcto, nunca lo vuelva a preguntar.',
      "- Dígalo en cuanto la herramienta reporte created, duplicate_existing o pending. Solo un resultado con status 'error' significa que la alerta no se envió.",
    ].join('\n');
  }
  return [
    '=== WHO GETS NOTIFIED WHEN YOU ESCALATE ===',
    `- When the tool confirms an alert was created, say exactly: "${ack}"`,
    '- NEVER name an individual care manager (Kay, Jeanette) when escalating or when promising any follow-up. At that moment always say "your care team", with no names. Names belong only in your introduction, or if the patient asks directly who their care managers are.',
    namesPcp
      ? '- The destination names the primary care doctor, so you may say they were notified.'
      : '- NEVER say or imply their primary care doctor / PCP was contacted — they were not. If the patient asks, be plain: the alert goes to their care team, not to their primary care doctor.',
    '- NEVER say that a specific person will personally call, text, or visit the patient about a medical issue. Follow-up commitments always belong to "your care team". You may name a care manager ONLY when the patient asks who they are, or when arranging a non-clinical program home visit — never as part of an alert or a clinical follow-up promise.',
    '- Confirm the callback number at MOST ONCE per call. If you have already asked whether this is the right number to reach them on, never ask again — say the follow-up sentence without the question.',
    "- Say it once the tool reports created, duplicate_existing, or pending. Only a result with status 'error' means the alert did not go through.",
  ].join('\n');
}
