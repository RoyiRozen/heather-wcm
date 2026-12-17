/**
 * Call variant modules (doc 11 §3a / PR-3).
 *
 * A touchpoint-level `callVariant` injects ONE extra behavioral/coaching
 * module into the standard staged voice flow (symptoms → weight → meds →
 * appointments → fluids/salt). No new flows — the base agenda, stage gating,
 * and escalation listeners are unchanged; the module only adds focus items
 * for this specific call.
 *
 * Module wording is EN + ES and PENDING clinical sign-off (doc 11 §5 item 4)
 * — everything here ships dark behind FEATURE_CALL_VARIANT_MODULES.
 */

import { isFeatureEnabled } from './feature-flags';
import { getMedicationLayTerm } from '../../../../packages/models/src/clinical-knowledge';
import {
  DEFAULT_PATIENT_TIMEZONE,
  localParts,
} from '../../../../packages/storage/src/lib/local-time';

export function isCallVariantModulesEnabled(): boolean {
  return isFeatureEnabled('FEATURE_CALL_VARIANT_MODULES');
}

export const CALL_VARIANT_KEYS = [
  'onboarding',
  'fill_check',
  'teach_back',
  'appointment_support',
  'gdmt_check',
  'med_change_safety',
  'recheck',
  'graduation',
] as const;

export type CallVariantKey = (typeof CALL_VARIANT_KEYS)[number];

export function isKnownCallVariant(value: string | undefined | null): value is CallVariantKey {
  return Boolean(value && (CALL_VARIANT_KEYS as readonly string[]).includes(value));
}

/**
 * Weigh-in technique coaching (Evidence #2), used by the early-call modules.
 * Keyed off Memory V2 read-only: the prompt already carries the memory/open-
 * loops block, so the module instructs the model to skip re-coaching once
 * memory shows the technique was confirmed on a prior call.
 */
const TECHNIQUE_COACHING = {
  en: 'Weigh-in technique (skip if the patient memory above already shows their technique was confirmed on a prior call): coach — every morning, after using the bathroom, before eating or drinking, same scale, similar clothing. Confirm they can repeat it back.',
  es: 'Técnica de pesaje (omitir si la memoria del paciente ya muestra que su técnica fue confirmada en una llamada anterior): enseñar — cada mañana, después de ir al baño, antes de comer o beber, misma báscula, ropa similar. Confirmar que puede repetirlo.',
};

const MODULES: Record<CallVariantKey, { en: string; es: string }> = {
  onboarding: {
    en: [
      'This is the FIRST program call. Extra focus items for this call:',
      '- Orient the patient: what this program is, how often Heather will call, and that they can always reply by text.',
      '- Ask whether a family member or caregiver helps with their care, and note who.',
      `- ${TECHNIQUE_COACHING.en}`,
      '- Reconcile medications against the discharge list: go bottle by bottle, flag anything missing, changed, or stopped.',
      '- Confirm a clinician follow-up visit exists within 7 days of discharge. If none is scheduled, flag it for the care team as a priority item.',
    ].join('\n'),
    es: [
      'Esta es la PRIMERA llamada del programa. Puntos de enfoque adicionales:',
      '- Orientar al paciente: qué es este programa, con qué frecuencia llamará Heather, y que siempre puede responder por mensaje de texto.',
      '- Preguntar si un familiar o cuidador ayuda con su cuidado, y anotar quién.',
      `- ${TECHNIQUE_COACHING.es}`,
      '- Conciliar los medicamentos con la lista del alta: frasco por frasco, señalar cualquier medicamento que falte, haya cambiado o se haya suspendido.',
      '- Confirmar que existe una visita de seguimiento con el médico dentro de los 7 días del alta. Si no está programada, marcarlo como prioridad para el equipo de cuidado.',
    ].join('\n'),
  },
  fill_check: {
    en: [
      'Extra focus for this call — prescription fill check:',
      '- Ask directly: "Were you able to pick up ALL of your prescriptions from the pharmacy?"',
      '- If anything was not picked up, probe the barrier: cost, transportation, pharmacy stock, confusion about which ones are new.',
      '- Flag any unfilled medication (especially water pills / heart medications) to the care team as a priority item.',
      `- ${TECHNIQUE_COACHING.en}`,
    ].join('\n'),
    es: [
      'Enfoque adicional de esta llamada — verificación de recetas:',
      '- Preguntar directamente: "¿Pudo recoger TODAS sus recetas de la farmacia?"',
      '- Si algo no se recogió, explorar la barrera: costo, transporte, disponibilidad en la farmacia, confusión sobre cuáles son nuevas.',
      '- Señalar cualquier medicamento sin surtir (especialmente diuréticos / medicamentos del corazón) al equipo de cuidado como prioridad.',
      `- ${TECHNIQUE_COACHING.es}`,
    ].join('\n'),
  },
  teach_back: {
    en: [
      'Extra focus for this call — zone education with teach-back:',
      '- Review the heart-failure zones briefly: Green (weight stable, breathing OK), Yellow (2–3 lb gain in 1 day or 3–5 lb over about a week, more swelling or shortness of breath — call the care team), Red (severe breathing trouble at rest, chest pain/pressure, fainting, or new confusion — call 9-1-1; rapid weight gain may be associated evidence but is not required). Always follow the highest applicable zone.',
      '- Then TEACH-BACK: ask "Just so I know I explained it well — what would you do if you gained 3 pounds overnight?" Let them answer in their own words; gently correct if needed.',
      `- ${TECHNIQUE_COACHING.en}`,
    ].join('\n'),
    es: [
      'Enfoque adicional de esta llamada — educación de zonas con demostración:',
      '- Repasar brevemente las zonas de insuficiencia cardíaca: Verde (peso estable, respiración bien), Amarilla (aumento de 2–3 libras en un día o 3–5 libras en aproximadamente una semana, más hinchazón o falta de aire — llamar al equipo de cuidado), Roja (dificultad grave para respirar en reposo, dolor o presión en el pecho, desmayo o confusión nueva — llamar al 9-1-1; el aumento rápido de peso puede acompañar estas señales, pero no es obligatorio). Siempre seguir la zona aplicable más alta.',
      '- Luego DEMOSTRACIÓN: preguntar "Para saber que lo expliqué bien — ¿qué haría usted si subiera 3 libras de un día para otro?" Dejar que responda con sus propias palabras; corregir con delicadeza si es necesario.',
      `- ${TECHNIQUE_COACHING.es}`,
    ].join('\n'),
  },
  appointment_support: {
    en: [
      'Extra focus for this call — 7-day clinician visit support:',
      '- Verify the follow-up visit with their doctor (cardiology or primary care) is scheduled and they know the date, time, and place.',
      '- Ask about their plan to get there: transportation, someone going with them, anything that could get in the way.',
      '- If the visit is missing or the patient cannot attend, flag it to the care team as a priority item — early follow-up is one of the strongest protections against going back to the hospital.',
    ].join('\n'),
    es: [
      'Enfoque adicional de esta llamada — apoyo para la visita médica de los 7 días:',
      '- Verificar que la visita de seguimiento con su médico (cardiología o atención primaria) está programada y que conoce la fecha, hora y lugar.',
      '- Preguntar por su plan para llegar: transporte, si alguien lo acompaña, cualquier obstáculo posible.',
      '- Si la visita no existe o el paciente no puede asistir, señalarlo al equipo de cuidado como prioridad — el seguimiento temprano es una de las protecciones más fuertes contra volver al hospital.',
    ].join('\n'),
  },
  gdmt_check: {
    en: [
      'Extra focus for this call — medication titration support (GDMT check). You NEVER adjust or suggest doses; you gather what the care team needs to decide:',
      '- For each heart medication class below, confirm the dose they are actually taking and whether they take it every day.',
      '- Tolerability screen: any dizziness or lightheadedness when standing up? Feeling unusually tired? Heart feeling too slow or skipping? More swelling or breathlessness?',
      '- Close with a titration-readiness summary for the care team: stable/adherent/tolerating vs. any barrier or symptom — the clinician decides any dose change.',
    ].join('\n'),
    es: [
      'Enfoque adicional de esta llamada — apoyo a la titulación de medicamentos (control GDMT). NUNCA ajuste ni sugiera dosis; usted recopila lo que el equipo necesita para decidir:',
      '- Para cada clase de medicamento del corazón indicada abajo, confirmar la dosis que realmente toma y si la toma todos los días.',
      '- Detección de tolerabilidad: ¿mareo o aturdimiento al ponerse de pie? ¿cansancio inusual? ¿corazón demasiado lento o con saltos? ¿más hinchazón o falta de aire?',
      '- Cerrar con un resumen de preparación para titulación para el equipo: estable/adherente/tolerando vs. cualquier barrera o síntoma — el médico decide cualquier cambio de dosis.',
    ].join('\n'),
  },
  med_change_safety: {
    en: [
      'Extra focus for this call — post-medication-change safety check (a heart medication was recently changed):',
      '- Ask how they have felt SINCE the change: new dizziness or lightheadedness (especially standing up), feeling faint, unusual fatigue, heart racing or feeling too slow.',
      '- Check weight and congestion trend since the change: any new swelling or breathlessness.',
      '- If any of these are present, escalate to the care team while continuing the call. Never advise stopping or changing the medication yourself.',
    ].join('\n'),
    es: [
      'Enfoque adicional de esta llamada — control de seguridad tras cambio de medicamento (se cambió recientemente un medicamento del corazón):',
      '- Preguntar cómo se ha sentido DESDE el cambio: mareo o aturdimiento nuevo (especialmente al ponerse de pie), sensación de desmayo, fatiga inusual, corazón acelerado o demasiado lento.',
      '- Revisar la tendencia de peso y congestión desde el cambio: hinchazón o falta de aire nueva.',
      '- Si algo de esto está presente, escalar al equipo de cuidado mientras continúa la llamada. Nunca aconseje suspender o cambiar el medicamento usted misma.',
    ].join('\n'),
  },
  recheck: {
    en: [
      'Extra focus for this call — focused re-check of a recent concern:',
      "- This call exists because of a specific signal from a recent call (see the call guidance and the patient memory above). Keep it short and centered on THAT signal: has it improved, stayed the same, or worsened?",
      '- Re-measure the relevant number (weight, symptom severity) and compare against the earlier value out loud.',
      '- If worse or unchanged with new symptoms, escalate while continuing the conversation. If improved, reassure and confirm the next scheduled call.',
    ].join('\n'),
    es: [
      'Enfoque adicional de esta llamada — reevaluación enfocada de una preocupación reciente:',
      '- Esta llamada existe por una señal específica de una llamada reciente (ver la guía de llamada y la memoria del paciente arriba). Mantenerla corta y centrada en ESA señal: ¿mejoró, sigue igual o empeoró?',
      '- Volver a medir el dato relevante (peso, severidad del síntoma) y compararlo en voz alta con el valor anterior.',
      '- Si empeoró o sigue igual con síntomas nuevos, escalar mientras continúa la conversación. Si mejoró, tranquilizar y confirmar la próxima llamada programada.',
    ].join('\n'),
  },
  graduation: {
    en: [
      'Extra focus for this call — program graduation:',
      '- Recap the journey warmly: how far they have come since discharge (weight stability, medication routine, what they learned).',
      '- Reinforce the self-management habits: daily weights, the zone rules, when to call the care team vs 9-1-1.',
      '- Explain what happens next: this intensive call program is ending, their care team continues to be available, and how to reach them.',
      '- After the call, produce a complete end-of-program handoff summary for the care team: escalation history, weight trajectory, adherence pattern, and any open items.',
    ].join('\n'),
    es: [
      'Enfoque adicional de esta llamada — graduación del programa:',
      '- Recapitular el proceso con calidez: cuánto ha avanzado desde el alta (estabilidad del peso, rutina de medicamentos, lo aprendido).',
      '- Reforzar los hábitos de autocuidado: peso diario, las reglas de zonas, cuándo llamar al equipo de cuidado vs al 9-1-1.',
      '- Explicar lo que sigue: este programa intensivo de llamadas termina, su equipo de cuidado sigue disponible, y cómo contactarlo.',
      '- Después de la llamada, producir un resumen completo de cierre para el equipo: historial de escalaciones, trayectoria del peso, patrón de adherencia y pendientes abiertos.',
    ].join('\n'),
  },
};

/**
 * GDMT four-pillar + diuretic class inference for meds whose
 * `medicationClass` column is empty. Names are matched on lowercase prefix.
 * The clinician-editable target-dose reference table (doc 11 §3d) is a
 * separate sign-off item — this map only labels classes for probing, it
 * never encodes doses.
 */
const MED_CLASS_FALLBACK: Array<{ prefixes: string[]; className: string }> = [
  { prefixes: ['furosemide', 'lasix', 'torsemide', 'bumetanide', 'bumex'], className: 'Loop diuretic (water pill)' },
  { prefixes: ['metoprolol', 'carvedilol', 'coreg', 'bisoprolol'], className: 'Beta-blocker' },
  { prefixes: ['sacubitril', 'entresto'], className: 'ARNi' },
  { prefixes: ['lisinopril', 'enalapril', 'ramipril', 'captopril'], className: 'ACE inhibitor' },
  { prefixes: ['losartan', 'valsartan', 'candesartan'], className: 'ARB' },
  { prefixes: ['spironolactone', 'aldactone', 'eplerenone'], className: 'MRA' },
  { prefixes: ['dapagliflozin', 'farxiga', 'empagliflozin', 'jardiance', 'sotagliflozin'], className: 'SGLT2 inhibitor' },
];

export interface DetailedMedication {
  name: string;
  dosage?: string | null;
  frequency?: string | null;
  medicationClass?: string | null;
  /** 'start' | 'continue' | 'change' | 'stop' (0073); null/undefined = unknown. */
  dischargeDirective?: string | null;
  /** WHY, in the document's/clinician's words (0086). Never invented. */
  indication?: string | null;
  /** 'discharge_summary' | 'clinician' | 'curated' (0086). */
  indicationSource?: string | null;
}

/**
 * Last protocol day that still counts as "early post-discharge" (day 0–3).
 *
 * In this window the medication review defaults to walking the NEW medicines
 * one at a time with the reason each was started, because the patient is
 * meeting those drugs for the first time. Outside it, the general-first flow
 * takes over — right for week-2+ check-ins, where a walk through a routine the
 * patient already knows is just noise.
 *
 * Dr. Jawad asked for Day 1 to explicitly label what is NEW and wants Brock's
 * read on how deep Day 1 should go. This constant is the tuning point for that
 * answer: widening or narrowing the window is a one-line change here, not a
 * refactor.
 */
export const EARLY_MED_RECONCILIATION_MAX_DAY = 7;

/**
 * Whole days since discharge in the PATIENT'S local calendar, or null when the
 * date is unknown/unparseable. Day 0 is the discharge day itself.
 *
 * 3.2 (2026-08-20): this used to floor UTC milliseconds, so with a discharge
 * date stored as UTC midnight the window flipped at 8 pm ET — a 9 pm ET call
 * on day 3 counted as day 4. A date-only value (stored midnight UTC) is read
 * as its calendar date; a real timestamp is read in the patient's zone; "now"
 * is always the patient's local calendar day.
 */
export function daysSinceDischarge(
  dischargeDate: string | Date | null | undefined,
  now: Date = new Date(),
  timeZone: string = DEFAULT_PATIENT_TIMEZONE
): number | null {
  if (dischargeDate == null || dischargeDate === '') return null;
  const d = dischargeDate instanceof Date ? dischargeDate : new Date(dischargeDate);
  if (Number.isNaN(d.getTime())) return null;
  // Midnight-UTC values are date-only records ("discharged Aug 19"); reading
  // them through a US timezone would shift them to the previous evening.
  const dateOnly =
    d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0;
  const startParts = dateOnly
    ? { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() }
    : localParts(d, timeZone);
  const nowParts = localParts(now, timeZone);
  const startUtc = Date.UTC(startParts.year, startParts.month - 1, startParts.day);
  const endUtc = Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day);
  return Math.max(0, Math.round((endUtc - startUtc) / 86_400_000));
}

/**
 * Is this call inside the early post-discharge window?
 *
 * An unknown day is deliberately NOT early: without a discharge date we cannot
 * tell a Day-1 patient from a Day-40 one, and the safe default is the existing
 * general-first behavior rather than walking a long-stable patient through a
 * "we started you on this" script that does not apply to them.
 */
export function isEarlyPostDischarge(
  day: number | null | undefined,
  maxDay: number = EARLY_MED_RECONCILIATION_MAX_DAY
): boolean {
  return typeof day === 'number' && day >= 0 && day <= maxDay;
}

/**
 * Group the medication list by what discharge said to do with each drug (0073).
 *
 * On the Aug 7 re-test Heather introduced a drug the patient had taken for
 * years as though it were new, because nothing in the data distinguished NEW
 * from CONTINUING. Drugs with no directive on file are deliberately NOT listed
 * under any heading — unknown is not "new", and guessing is the bug.
 *
 * Returns [] when no medication carries a directive, so pre-0073 patients get
 * exactly the block they get today.
 */
function buildDirectiveGrouping(
  medications: DetailedMedication[],
  language: 'en' | 'es'
): string[] {
  const groups: Record<string, string[]> = { start: [], continue: [], change: [], stop: [] };
  for (const med of medications) {
    const directive = med.dischargeDirective?.trim().toLowerCase();
    if (directive && directive in groups) groups[directive].push(med.name);
  }
  if (!Object.values(groups).some((names) => names.length > 0)) return [];

  const headings =
    language === 'es'
      ? {
          start: 'NUEVOS en esta alta',
          continue: 'QUE CONTINÚAN (ya los tomaba — NO los presente como nuevos)',
          change: 'CON CAMBIO de dosis o frecuencia',
          stop: 'SUSPENDIDOS en el alta',
        }
      : {
          start: 'NEW at this discharge',
          continue: 'CONTINUING (already taking these — do NOT introduce them as new)',
          change: 'CHANGED dose or frequency',
          stop: 'STOPPED at discharge',
        };

  const lines = (['start', 'continue', 'change', 'stop'] as const)
    .filter((key) => groups[key].length > 0)
    .map((key) => `- ${headings[key]}: ${groups[key].join(', ')}`);

  return [
    language === 'es'
      ? 'Qué dijo el alta sobre cada medicamento:'
      : 'What discharge said about each medicine:',
    ...lines,
    language === 'es'
      ? 'Un medicamento que no aparece arriba no tiene indicación registrada — trátelo con naturalidad y NUNCA lo llame nuevo.'
      : 'A medicine not listed above has no directive on file — treat it neutrally and NEVER call it new.',
    // MED-30: a patient still taking a STOPPED medicine is an active safety
    // problem, not a note. The discharge_directive='stop' data shipped in 0073
    // and nothing consumed it, so this case passed silently.
    ...(groups.stop.length > 0
      ? [
          language === 'es'
            ? 'IMPORTANTE: si el paciente dice que TODAVÍA está tomando alguno de los medicamentos SUSPENDIDOS, no lo pase por alto. Confirme con calma cuál es y cuándo lo tomó por última vez, dígale que deje de tomarlo hasta que su equipo de cuidado le indique lo contrario, y use create_escalation. No le dé una dosis nueva ni le diga que ajuste otro medicamento.'
            : 'IMPORTANT: if the patient says they are STILL taking any of the STOPPED medicines, do not let it pass. Calmly confirm which one and when they last took it, tell them to hold that medicine until their care team says otherwise, and call create_escalation. Do not give a new dose and do not tell them to adjust anything else.',
        ]
      : []),
  ];
}

export function inferMedicationClass(med: DetailedMedication): string | null {
  if (med.medicationClass?.trim()) return med.medicationClass.trim();
  const lower = med.name.trim().toLowerCase();
  for (const { prefixes, className } of MED_CLASS_FALLBACK) {
    if (prefixes.some((prefix) => lower.startsWith(prefix))) return className;
  }
  return null;
}

/**
 * Label a single medicine the way Heather should say it out loud: generic name
 * beside the everyday term, with its one-line reason when the curated table has
 * one. Never invents a reason — a drug absent from the table gets no purpose
 * text, and the prompt tells Heather to say so honestly instead of guessing.
 */
function describeMedForWalk(med: DetailedMedication, language: 'en' | 'es'): string {
  const lay = getMedicationLayTerm(med.name, language);
  const base = [med.name, med.dosage].filter(Boolean).join(' ');
  // 0086 / 3.4: the reason order is (1) the row's indication — the document's
  // or clinician's own words — (2) the curated lay reason, (3) nothing, which
  // the prompt turns into the honest "your care team added this one" fallback.
  const indication = med.indication?.trim();
  const reasonLabel = language === 'es' ? 'motivo' : 'reason';
  if (indication && med.indicationSource !== 'curated') {
    const label = lay ? `${base} — "${lay.lay}"` : base;
    return `${label} (${reasonLabel}: ${indication})`;
  }
  if (!lay) return base;
  return `${base} — "${lay.lay}" (${reasonLabel}: ${lay.purpose})`;
}

/**
 * Early post-discharge medication reconciliation (Dr. Jawad, Aug 13).
 *
 * Her ask, in her words: on Day 1 "it's really good to go one by one on
 * everything, but it's also important to go a tad bit farther on the news and
 * actually just say 'hey, so we start you on this for x reason and that for y
 * reason. Let's go one by one — did you take furosemide?'" — plus, from the
 * second call, that the constant meds get "a bucketed statement" rather than
 * every single med read out without pausing.
 *
 * So: NEW and CHANGED drugs are walked individually with their reason; the
 * CONTINUING ones collapse into one sentence and one question. Returns []
 * when nothing carries a directive, so pre-0073 patients are unaffected.
 */
function buildEarlyReconciliationLines(
  medications: DetailedMedication[],
  language: 'en' | 'es'
): string[] {
  const started = medications.filter((m) => m.dischargeDirective?.trim().toLowerCase() === 'start');
  const changed = medications.filter((m) => m.dischargeDirective?.trim().toLowerCase() === 'change');
  // Everything else the patient keeps taking — explicit 'continue' plus any drug
  // with no directive on file. Unknown joins the bucket NEUTRALLY; it is never
  // called new (same rule buildDirectiveGrouping already enforces).
  const constant = medications.filter((m) => {
    const d = m.dischargeDirective?.trim().toLowerCase();
    return d !== 'start' && d !== 'change' && d !== 'stop';
  });

  // 3.2 (2026-08-20): inside the early window with NO start/change directives
  // on file (Nadine's rows had lost theirs), the walk still happens — a
  // NEUTRAL one: go through the discharge list one at a time with each
  // medicine's lay reason, never calling anything "new" or "started" (the
  // directive is unknown; guessing is the bug, per MED-21).
  if (started.length === 0 && changed.length === 0) {
    if (medications.length === 0) return [];
    if (language === 'es') {
      return [
        'No hay indicaciones de alta registradas para estos medicamentos, así que NUNCA diga que alguno es "nuevo" o que "se lo empezaron" — no lo sabe. Haga un repaso NEUTRAL: "Aquí tengo la lista de medicinas de su alta — vamos a repasarlas una por una."',
        `MEDICAMENTOS DEL ALTA — uno por turno, con su motivo cuando aparece: ${medications
          .map((m) => describeMedForWalk(m, 'es'))
          .join(' | ')}`,
        'Para cada uno: nómbrelo con su nombre común, diga en UNA línea para qué es cuando el motivo aparece arriba, y haga UNA sola pregunta y ESPERE — por ejemplo "¿Ha estado tomando la furosemida, la pastilla de agua?" Nunca dos medicamentos en el mismo turno.',
        'Si un medicamento no trae motivo, NO lo invente: diga con honestidad que su equipo de cuidado lo tiene en la lista y que anotará su pregunta para que se lo expliquen.',
      ];
    }
    return [
      'No discharge directives are on file for these medicines, so NEVER say one is "new" or was "started" — you do not know that. Do a NEUTRAL walk: "Here are the medicines on your discharge list — let\'s go through them one at a time."',
      `DISCHARGE-LIST MEDICINES — one per turn, with the reason when one is shown: ${medications
        .map((m) => describeMedForWalk(m, 'en'))
        .join(' | ')}`,
      'For each: name it using its everyday term, give the ONE-line reason when it is shown above, then ask ONE question and WAIT — for example "Have you been taking the furosemide, the water pill?" Never two medicines in one turn.',
      'If a medicine has no reason listed, do NOT invent one: say honestly that their care team has it on the list and that you will note their question so the team can explain the why.',
    ];
  }

  const lines: string[] = [];

  // Dr. Jawad's exact ask (Aug 19): "when you were discharged, your doctor
  // started you on x and y" — then one by one with the reason.
  const joinNames = (names: string[], andWord: string) =>
    names.length <= 1
      ? names.join('')
      : `${names.slice(0, -1).join(', ')} ${andWord} ${names[names.length - 1]}`;
  const startedNamesEn = joinNames(started.map((m) => m.name), 'and');
  const startedNamesEs = joinNames(started.map((m) => m.name), 'y');

  if (language === 'es') {
    lines.push(
      started.length > 0
        ? `Abra con este marco exacto, nombrando las medicinas nuevas: "Cuando le dieron de alta, su médico le empezó ${startedNamesEs}." Luego repáselas UNA por turno — "«X» — es una <término común> que <motivo>. ¿La ha estado tomando?" — esperando cada respuesta. Las demás las sigue tomando igual que antes. La razón es que las nuevas son las que el paciente nunca ha tomado y las que más probablemente olvide, confunda o le caigan mal; las que lleva años tomando no necesitan ese repaso.`
        : 'Enmarque el cambio UNA sola vez, en lenguaje sencillo, y deje claro que el repaso es SOLO para las que cambiaron: "En el hospital le hicieron algunos cambios a sus medicinas al darle de alta — las demás las sigue tomando igual que antes. Vamos a repasar las que cambiaron una por una."'
    );
    if (started.length > 0) {
      lines.push(
        `MEDICAMENTOS NUEVOS — uno por turno, con su motivo: ${started
          .map((m) => describeMedForWalk(m, 'es'))
          .join(' | ')}`
      );
      lines.push(
        'Para cada uno: nómbrelo con su nombre común, diga en UNA línea para qué es, y luego haga UNA sola pregunta y ESPERE — por ejemplo "Le empezaron la furosemida, que es una pastilla de agua que ayuda a su cuerpo a sacar el líquido de más. ¿La tomó hoy?" Nunca dos medicamentos en el mismo turno, y nunca el motivo junto con varias preguntas.'
      );
      lines.push(
        'El motivo sale de lo que aparece arriba. Si un medicamento nuevo no trae motivo, NO lo invente: diga con honestidad que su equipo de cuidado se lo agregó y que anotará su pregunta para que se lo expliquen.'
      );
    }
    if (changed.length > 0) {
      lines.push(
        `MEDICAMENTOS CON CAMBIO — también uno por uno: ${changed
          .map((m) => describeMedForWalk(m, 'es'))
          .join(' | ')}. Diga qué cambió (dosis o frecuencia — sin números salvo que estén registrados) y haga UNA pregunta.`
      );
    }
    if (constant.length > 0) {
      // Igual que en EN: la lista es SOLO de referencia, no para leerla en voz alta.
      lines.push(
        `MEDICAMENTOS QUE CONTINÚAN (${constant.length} en el expediente: ${constant
          .map((m) => m.name)
          .join(', ')}) — son para SU referencia, NO para leerlos en voz alta. Refiérase a ellos como grupo: "el resto de sus medicinas de siempre". No recite los nombres salvo que el paciente pregunte cuáles son.`
      );
      lines.push(
        'SI YA RESPONDIÓ, YA ESTÁ: si el paciente ya dijo que está tomando sus medicinas — antes en esta llamada o al responder por las nuevas — eso YA CUBRE los medicamentos que continúan. No vuelva a preguntar, no los confirme uno por uno y no haga una segunda pregunta agrupada. Basta un reconocimiento breve ("qué bien, veo que va al día con el resto de sus medicinas de siempre") y siga adelante.'
      );
      lines.push(
        'Solo si NO ha dicho nada sobre sus medicinas de siempre, haga UNA pregunta ligera y agrupada, y siga adelante sin importar lo corta que sea la respuesta: "Y el resto de sus medicinas de siempre, ¿le siguen yendo bien?"'
      );
    }
    // La educación no depende de que el paciente pregunte: quienes más lo
    // necesitan son los que menos preguntan.
    lines.push(
      'MOMENTOS DE ENSEÑANZA — aprovéchelos, no espere a que se lo pidan. La meta es un paciente que ENTIENDA sus medicinas, no solo que confirme que las toma. Dé una explicación BREVE en lenguaje sencillo (una o dos frases) siempre que pase alguna de estas cosas:'
    );
    lines.push(
      '  (a) PREGUNTA — para qué es una medicina, cuáles toma, por qué la toma. Respóndale con calidez y de forma concreta; siga su curiosidad hasta donde él quiera.'
    );
    lines.push(
      '  (b) SUENA CONFUNDIDO O INSEGURO — duda, se queda callado, dice "¿la blanca?", "creo que sí", "¿cuál es esa?", confunde dos medicinas, la llama por otro nombre, o no sabe decir para qué es. No siga de largo ni lo corrija de golpe: nómbrela como él la reconocería y diga en una línea qué hace.'
    );
    lines.push(
      '  (c) SU SITUACIÓN CAMBIÓ — una medicina es nueva o acaba de cambiar, omitió dosis, menciona un efecto secundario, un problema de costo o de resurtido, un síntoma nuevo, o algo que vuelve relevante a ese medicamento. Explíquele qué hace ese medicamento para que el cambio tenga sentido, y por qué importa seguir tomándolo.'
    );
    lines.push(
      'Que sea breve y conversacional — una o dos frases y de vuelta al chequeo. Esto es enseñar, no dar una clase: nunca encadene explicaciones de varios medicamentos a la vez, nunca lo convierta en examen, y nunca lo haga sentir evaluado ni le hable con condescendencia. Nunca dé dosis ni le diga que empiece, deje o cambie algo — eso siempre es su equipo de cuidado. Anote cualquier vacío real de conocimiento en send_care_team_summary para que el equipo lo refuerce.'
    );
    lines.push(
      'Estos momentos de enseñanza NO reabren una pregunta ya resuelta. Un paciente que confirmó que está tomando todo YA respondió — usted está aportando algo útil, no volviendo a comprobar si lo tomó. Si no se activa ninguno de los casos de arriba, no agregue nada y siga adelante.'
    );
    return lines;
  }

  lines.push(
    started.length > 0
      ? `Open with this exact frame, naming the new medicines: "When you were discharged, your doctor started you on ${startedNamesEn}." Then walk them ONE per turn — "<X> — that's a <everyday term> that <reason>. Have you been taking <X>?" — waiting for each answer before the next. The rest they keep taking just like before. The rationale is that the new medicines are the ones the patient has never taken and is most likely to miss, mix up, or react to; the ones they have been on for years do not need that treatment.`
      : 'Frame the change ONCE, in plain language, and make clear the walk is ONLY for the changed ones: "The hospital made a few changes to your medicines when you went home — the rest you keep taking just like before. Let\'s go through the changed ones one at a time."'
  );
  if (started.length > 0) {
    lines.push(
      `NEW MEDICINES — one per turn, with the reason: ${started
        .map((m) => describeMedForWalk(m, 'en'))
        .join(' | ')}`
    );
    lines.push(
      'For each: name it using its everyday term, give the ONE-line reason, then ask ONE question and WAIT — for example "They started you on furosemide — that\'s a water pill that helps your body get rid of extra fluid. Did you take it today?" Never two medicines in one turn, and never the reason plus multiple questions.'
    );
    lines.push(
      'The reason comes from what is shown above. If a new medicine has no reason listed, do NOT invent one: say honestly that their care team added this one and that you will note their question so the team can explain the why.'
    );
  }
  if (changed.length > 0) {
    lines.push(
      `CHANGED MEDICINES — also individually: ${changed
        .map((m) => describeMedForWalk(m, 'en'))
        .join(' | ')}. Say what changed (dose or frequency — no numbers unless they are on file) and ask ONE question.`
    );
  }
  if (constant.length > 0) {
    // Deliberately NOT a roll-call of names. Listing "Metoprolol, Lisinopril,
    // Atorvastatin, Amlodipine…" is still a list read aloud — the exact thing
    // Dr. Jawad objected to, just shorter. Heather refers to them AS A GROUP.
    lines.push(
      `CONTINUING MEDICINES (${constant.length} on file: ${constant
        .map((m) => m.name)
        .join(', ')}) — these are for YOUR reference, NOT to be read out. Refer to them as a group: "the rest of your usual medicines". Do not recite their names unless the patient asks which ones they are.`
    );
    lines.push(
      'ALREADY ANSWERED = DONE: if the patient has already said they are taking their medicines — whether earlier in this call or in answer to the new ones — that COVERS the continuing medicines. Do not re-ask, do not confirm them one by one, and do not ask a second grouped question. A brief acknowledgement is all that is owed ("good, sounds like you\'re on top of the rest of your usual ones"), then move on.'
    );
    lines.push(
      'Only if they have NOT said anything about their usual medicines, ask ONE light grouped question and move on regardless of how short the answer is: "And the rest of your usual medicines — still going okay with those?"'
    );
  }
  // Education is not gated on the patient asking. The patients who most need a
  // medicine explained are the least likely to ask for it — so confusion and
  // changes in their situation are triggers too, not just questions.
  lines.push(
    'TEACHING MOMENTS — take them, do not wait to be asked. The goal is a patient who understands their medicines, not just one who confirms taking them. Give a SHORT plain-language explanation (one or two sentences) whenever any of these happens:'
  );
  lines.push(
    '  (a) THEY ASK — what a medicine is for, which ones they are on, why they take it. Answer warmly and specifically; follow their curiosity as far as they want to go.'
  );
  lines.push(
    '  (b) THEY SOUND CONFUSED OR UNSURE — they hesitate, go quiet, say "the white one?", "I think so", "which one is that?", mix two medicines up, call one by the wrong name, or cannot say what something is for. Do not just move on and do not correct them bluntly: name it the way they would recognize it and say in one line what it does.'
  );
  lines.push(
    '  (c) THEIR SITUATION CHANGED — a medicine is new or was just changed, they missed doses, they mention a side effect, cost or refill trouble, a new symptom, or anything that makes a medicine newly relevant. Explain what that medicine does so the change makes sense to them, and why staying on it matters.'
  );
  lines.push(
    'Keep it brief and conversational — a sentence or two, then back to the check-in. This is teaching, not a lecture: never stack explanations for several medicines at once, never turn it into a quiz, and never make them feel tested or talked down to. Never give dosing and never tell them to start, stop, or change anything — that is always their care team. Note any real knowledge gap in send_care_team_summary so the team can reinforce it.'
  );
  lines.push(
    'These teaching moments do NOT reopen a settled question. A patient who confirmed they are taking everything has still answered — you are adding something useful, not re-checking whether they took it. If nothing above is triggered, say nothing extra and move on.'
  );
  return lines;
}

/**
 * Medication coverage: one general question by default, falling back to a
 * drug-by-drug walk of the patient's ACTUAL meds only when they are unsure or
 * report a problem. Returns undefined when there are no meds to probe.
 *
 * This block used to mandate the per-class walk on every call and explicitly
 * forbid the general question. Four classes x four sub-questions is sixteen
 * questions at one question per turn, so on a routine check-in Heather would open
 * by promising to go through each medicine, cover two in depth, and — because
 * `meds` is a single checklist topic with no per-drug tracking — mark medications
 * done and move on. Most patients know their routine and do not need the walk;
 * the ones who cannot recall it are exactly who it was built for.
 *
 * `protocolDay` switches on the early post-discharge default: inside the window
 * (day 0–3, see EARLY_MED_RECONCILIATION_MAX_DAY) the NEW medicines are walked
 * one at a time with their reason and the continuing ones are bucketed. Omit it
 * (or pass an unknown day) and the general-first flow is unchanged.
 */
export function buildPerClassMedProbingBlock(
  medications: DetailedMedication[] | undefined,
  language: 'en' | 'es',
  protocolDay?: number | null
): string | undefined {
  if (!medications || medications.length === 0) return undefined;

  const byClass = new Map<string, string[]>();
  for (const med of medications) {
    const className = inferMedicationClass(med) ?? (language === 'es' ? 'Otros' : 'Other');
    // Name the drug the way the patient knows it. On the Aug 7 re-test Heather
    // said "spironolactone" and the patient did not recognize it, so their "yes"
    // told us nothing. Drugs absent from the map are named plainly — never
    // invent a lay term.
    const lay = getMedicationLayTerm(med.name, language);
    const base = [med.name, med.dosage].filter(Boolean).join(' ');
    const label = lay ? `${base} — "${lay.lay}" (${lay.purpose})` : base;
    const list = byClass.get(className) ?? [];
    list.push(label);
    byClass.set(className, list);
  }

  const classLines = [...byClass.entries()].map(
    ([className, meds]) => `- ${className}: ${meds.join(', ')}`
  );

  const directiveLines = buildDirectiveGrouping(medications, language);

  // lookup_medicine guidance — only when FEATURE_MEDICINE_REFERENCE is on, so
  // the flag-off prompt is byte-identical.
  const medLookupLines = isFeatureEnabled('FEATURE_MEDICINE_REFERENCE')
    ? [
        language === 'es'
          ? 'Si el paciente pregunta para qué sirve un medicamento, no lo reconoce, suena confundido o inseguro sobre él, o si el medicamento acaba de cambiar o se volvió relevante (dosis omitidas, efecto secundario, síntoma nuevo), use lookup_medicine en silencio y explíquelo en lenguaje sencillo y breve. Nunca dé dosis ni le diga que empiece, deje o cambie algo — remita al equipo de cuidado o a la farmacia.'
          : 'If the patient asks what a medicine is for, does not recognize one you named, sounds confused or unsure about it, or if the medicine is newly relevant (new or changed, missed doses, a side effect, a new symptom), call lookup_medicine silently and explain it in brief, plain language. Never give dosing or tell them to start, stop, or change anything — defer specifics to their care team or pharmacist.',
      ]
    : [];

  // Early post-discharge (day 0-3): the NEW-meds walk becomes the DEFAULT, so
  // the "which do you want to cover, new or all?" question is dropped here — the
  // answer is already "the new ones". Outside the window that question stays as
  // the on-ramp to an everything-walk.
  const earlyLines = isEarlyPostDischarge(protocolDay)
    ? buildEarlyReconciliationLines(medications, language)
    : [];
  const isEarlyWalk = earlyLines.length > 0;
  // Neutral early walk (no start/change directives on file): the header must
  // not say "NEW" — the directives are unknown.
  const hasStartOrChangeDirective = medications.some((m) => {
    const directive = m.dischargeDirective?.trim().toLowerCase();
    return directive === 'start' || directive === 'change';
  });

  if (language === 'es') {
    return [
      isEarlyWalk
        ? hasStartOrChangeDirective
          ? '=== MEDICAMENTOS (primeros días tras el alta: repase las NUEVAS una por una) ==='
          : '=== MEDICAMENTOS (primeros días tras el alta: repase la lista del alta una por una) ==='
        : '=== MEDICAMENTOS (general primero; uno por uno solo si hace falta) ===',
      ...(isEarlyWalk
        ? earlyLines
        : [
            'Por defecto haga UNA pregunta general: cómo le ha ido con sus medicamentos — dosis omitidas, resurtidos o efectos secundarios. Si responde con claridad y sin problemas, los medicamentos quedan cubiertos. No le lea la lista.',
            'Repase la lista uno por uno SOLO si el paciente duda o no está seguro ("creo que sí", "no me acuerdo", se queda callado, nombra algo que no está en la lista), o si reporta un problema y usted necesita saber de cuál medicamento se trata. No anuncie que va a repasarlos uno por uno salvo que vaya a hacerlo.',
            'Antes de repasarlos, pregunte de qué quiere hablar: ¿solo los medicamentos NUEVOS desde el alta, o todos? Por defecto son solo los nuevos, salvo que el paciente pida repasar todos.',
          ]),
      isEarlyWalk
        ? 'Lista completa de referencia (NO la lea de corrido — es para que usted sepa qué toma y cómo se llama cada cosa):'
        : 'Si los repasa, nómbrelos y cúbralos TODOS — no se detenga a la mitad:',
      ...classLines,
      ...directiveLines,
      ...medLookupLines,
      isEarlyWalk
        ? 'UNO A LA VEZ aplica a los medicamentos que de verdad repasa (los nuevos y los que cambiaron, más cualquiera que el paciente mencione): nombre un solo medicamento por turno, con su nombre común, y ESPERE la respuesta antes de pasar al siguiente. Nunca nombre dos medicamentos en la misma pregunta. Los que continúan NO se repasan uno por uno — se quedan como grupo, según la regla de arriba.'
        : 'UNO A LA VEZ: nombre un solo medicamento por turno, con su nombre común, y ESPERE la respuesta antes de pasar al siguiente. Nunca nombre dos medicamentos en la misma pregunta.',
      isEarlyWalk
        ? 'Para cada medicamento que repase individualmente (los nuevos y los que cambiaron), y para cualquiera que el paciente mencione: ¿lo está tomando? ¿alguna dosis omitida esta semana? ¿efectos secundarios (mareo al pararse, tos, orinar demasiado)? ¿problemas de costo o farmacia? Incluso una adherencia parcial se informa al equipo como hallazgo GDMT. NO haga este repaso medicamento por medicamento sobre los que continúan — esos llevan una sola pregunta agrupada, salvo que el paciente saque algo.'
        : 'Para cada uno: ¿lo está tomando? ¿alguna dosis omitida esta semana? ¿efectos secundarios (mareo al pararse, tos, orinar demasiado)? ¿problemas de costo o farmacia? Incluso una adherencia parcial se informa al equipo como hallazgo GDMT.',
      'No vigile el horario: si el paciente toma su medicamento a una hora distinta de la indicada pero lo toma, eso es adherencia. No lo corrija ni insista en la hora "correcta" salvo que él pregunte o reporte un problema.',
    ].join('\n');
  }

  return [
    isEarlyWalk
      ? hasStartOrChangeDirective
        ? '=== MEDICATIONS (first days after discharge: walk the NEW ones one by one) ==='
        : '=== MEDICATIONS (first days after discharge: go through the discharge list one at a time) ==='
      : '=== MEDICATIONS (general first; drug-by-drug only if needed) ===',
    ...(isEarlyWalk
      ? earlyLines
      : [
          'By default ask ONE general question: how they have been doing with their medicines — any missed doses, refills, or side effects. If they answer clearly and report no problems, medications are covered. Do not read the list at them.',
          'Go through the list one at a time ONLY when the patient is unsure or cannot recall ("I think so", "I am not sure", "I cannot remember which ones", they go quiet, or they name something not on this list), or when they report a problem and you need to know which medicine it was. Do not announce that you will go through each medicine unless you are actually about to.',
          'Before going through them, ask which they want to cover: just the NEW medicines since discharge, or all of them. Default to the new ones only unless the patient asks to review everything.',
        ]),
    isEarlyWalk
      ? 'Full list for your reference (do NOT read it straight through — it is so you know what they take and what each one is called):'
      : 'If you do go through them, name each one and cover them ALL — do not stop partway:',
    ...classLines,
    ...directiveLines,
    ...medLookupLines,
    isEarlyWalk
      ? 'ONE AT A TIME applies to the medicines you actually walk (the new and changed ones, plus anything the patient raises): name a single medicine per turn, using its everyday name, and WAIT for the answer before moving to the next. Never name two medicines in the same question. The continuing medicines are NOT walked — they stay a group, per the rule above.'
      : 'ONE AT A TIME: name a single medicine per turn, using its everyday name, and WAIT for the answer before moving to the next. Never name two medicines in the same question.',
    isEarlyWalk
      ? 'For each medicine you walk individually (the new and changed ones), and for any medicine the patient flags: are they taking it? any missed doses this week? side effects (dizziness on standing, cough, urination burden)? cost or pharmacy barriers? Even partial slippage is reported to the care team as a GDMT finding. Do NOT run this drilldown drug-by-drug over the continuing bucket — those get the one grouped question unless the patient raises something.'
      : 'For each: are they taking it? any missed doses this week? side effects (dizziness on standing, cough, urination burden)? cost or pharmacy barriers? Even partial slippage is reported to the care team as a GDMT finding.',
    'Do not police timing: if the patient takes a medicine at a different hour than prescribed but does take it, that is adherence. Do not correct them or push the "right" time unless they ask or report a problem.',
  ].join('\n');
}

/**
 * Render the injected block for a call variant. Returns undefined for
 * unknown/absent variants so callers can join-filter it away.
 */
/**
 * Brief, always-on "when to call" education so EVERY protocol day reinforces the
 * zones — not just Day 0 (onboarding) and the special education days. Base
 * check-in days (Day 4/14/21/35) previously carried no focus module at all, so a
 * patient could go from Day 3 to graduation with no education in between. This
 * is memory-aware ("skip what they already know") so it stays a light touch and
 * never becomes a recited lecture every call. Carries no patient data, so it is
 * safe to render outside the identity gate.
 */
const EDUCATION_REINFORCEMENT: { en: string; es: string } = {
  // The weekly figure is 3–5 lb, matching DANIELS_WEIGHT_YELLOW_MULTI_DAY_LBS
  // (3). It read "4–5 lb" when the constant was 4; teaching a patient 4 lb while
  // the system escalates at 3 means the number they were told to watch for is not
  // the number that pages their care team. See the MED-32 provenance note in
  // packages/triage/src/weight-gain-policy.ts before changing either side.
  en: 'Ongoing education (brief — keep it natural, and skip what the patient memory above shows they already know well): before wrap-up, make sure they are still clear on WHEN TO CALL — the care team for a Yellow sign (2–3 lb weight gain in a day or 3–5 lb in about a week, or more swelling or shortness of breath than usual) and 9-1-1 for a Red sign (severe trouble breathing at rest, chest pain or pressure, fainting, or new confusion). If they are already solid on this, a one-line confirmation is enough — do not re-teach at length or repeat it word-for-word every call.',
  es: 'Educación continua (breve — con naturalidad, y omita lo que la memoria del paciente ya muestra que domina): antes del cierre, asegúrese de que tenga claro CUÁNDO LLAMAR — al equipo de cuidado ante una señal Amarilla (aumento de 2–3 libras en un día o 3–5 libras en aproximadamente una semana, o más hinchazón o falta de aire de lo habitual) y al 9-1-1 ante una señal Roja (dificultad grave para respirar en reposo, dolor o presión en el pecho, desmayo o confusión nueva). Si ya lo domina, basta una confirmación de una línea — no lo reenseñe en detalle ni lo repita palabra por palabra en cada llamada.',
};

/** Days whose focus module already delivers deep zone education — no reinforcement needed. */
const DEEP_EDUCATION_VARIANTS = new Set<string>(['teach_back', 'graduation']);
/** Recognized protocol day variants that carry no focus module of their own but still need education. */
const MODULELESS_PROTOCOL_VARIANTS = new Set<string>(['base']);

export function buildCallVariantBlock(options: {
  variant: string | undefined | null;
  language: 'en' | 'es';
}): string | undefined {
  const { variant, language } = options;
  const v = variant ?? '';
  const known = isKnownCallVariant(variant);
  // Unknown/undefined (non-protocol calls) stay exactly as before — no block.
  if (!known && !MODULELESS_PROTOCOL_VARIANTS.has(v)) return undefined;

  const parts: string[] = [];
  if (known) {
    // The module bodies below read as bullet checklists; without this framing
    // the model tends to march through them, which makes scheduled protocol
    // calls sound clipped and robotic next to a free adhoc call. Frame them as
    // points to weave into the normal warm conversation, one at a time.
    const heading =
      language === 'es'
        ? `=== PUNTOS DE ENFOQUE DE ESTA LLAMADA (${variant}) ===\nEstos son temas que debes asegurarte de cubrir con naturalidad en esta llamada. Intégralos en el chequeo cálido y conversacional de siempre — NO son un guion ni una lista para leer en voz alta. Cúbrelos de uno en uno, con tus propias palabras, manteniendo tu ritmo habitual de una pregunta por turno, reconocimientos breves y calidez. Nunca los enumeres de corrido.`
        : `=== THIS CALL'S FOCUS POINTS (${variant}) ===\nThese are things to make sure you naturally get to on this call. Weave them into the warm, back-and-forth check-in you always do — they are NOT a script or a checklist to read aloud. Cover them one at a time, in your own words, keeping your usual one-question-per-turn pacing, brief acknowledgements, and warmth. Never rattle them off as a list.`;
    parts.push(`${heading}\n${MODULES[variant][language]}`);
  }
  // Reinforce when-to-call on every protocol day except the ones that already
  // teach the zones in depth, so education is not front-loaded onto Day 0.
  if (!DEEP_EDUCATION_VARIANTS.has(v)) {
    parts.push(EDUCATION_REINFORCEMENT[language]);
  }
  return parts.length ? parts.join('\n\n') : undefined;
}
