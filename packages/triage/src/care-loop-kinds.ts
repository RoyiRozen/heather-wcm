/**
 * Care loop kinds (close the loop, FEATURE_CARE_LOOPS). Pure data: one entry
 * per kind in plan §5.2 — the standing-test verdict and inversion, the patient-
 * and care-team-facing title templates (EN/ES, placeholders only, never free
 * text), which evidence may close it, whether patient asks count against it,
 * and the ordered ladder of rungs the worker climbs.
 *
 * The standing test: "Does this ask the patient to do something, or does it do
 * something for them?" `invert` kinds are ones Heather does FOR the patient;
 * `keep` kinds are ones where the patient acting is the point.
 *
 * Template placeholders: {label} (visit/test/order label), {place} (office,
 * pharmacy, supplier or agency label), {item} (medicine or equipment label),
 * {when} (a date/time already formatted for the patient's language).
 */
import type { CareLoopKind, CareLoopVerifiedBy } from '../../storage/src/schema';

export type CareLoopLanguage = 'en' | 'es';

export interface CareLoopTitleSet {
  /** Short label for the care-team card. */
  title: string;
  /** Patient-facing line once closed on verified evidence. */
  done: string;
  /** Patient-facing line once closed on the patient's own report ("you told me"). */
  reported: string;
  /** The one plain question for the patient, when the ladder needs them (Invert kinds only). */
  ask?: string;
  /** Short in-progress phrase for the care-team card. */
  inProgress: string;
}

export interface CareLoopKindSpec {
  kind: CareLoopKind;
  verdict: 'keep' | 'invert';
  /** The inversion from plan §5.2, verbatim in spirit. */
  inversion: string;
  titles: Record<CareLoopLanguage, CareLoopTitleSet>;
  allowedVerifiedBy: readonly CareLoopVerifiedBy[];
  /** False for Keep kinds: the patient acting is the point, so it is not a burden. */
  countsPatientAsks: boolean;
  ladder: readonly string[];
}

/** Evidence strong enough to close a loop as verified (plan §5.1). */
export const VERIFIED_SOURCES: readonly CareLoopVerifiedBy[] = ['ehr', 'payer', 'third_party_call', 'care_team', 'teach_back'];

export const CARE_LOOP_KIND_SPECS: Record<CareLoopKind, CareLoopKindSpec> = {
  followup_visit: {
    kind: 'followup_visit',
    verdict: 'invert',
    inversion: '"Remind the patient to book" becomes "book it, then tell the patient when it is."',
    titles: {
      en: {
        title: '{label} visit',
        done: 'Your {label} visit is booked for {when} at {place}.',
        reported: 'You told me your {label} visit is taken care of.',
        ask: 'Did you make it to your {label} visit?',
        inProgress: 'Booking the {label} visit',
      },
      es: {
        title: 'Cita: {label}',
        done: 'Su cita de {label} está programada para el {when} en {place}.',
        reported: 'Usted me dijo que su cita de {label} ya está resuelta.',
        ask: '¿Pudo ir a su cita de {label}?',
        inProgress: 'Programando la cita de {label}',
      },
    },
    allowedVerifiedBy: ['ehr', 'third_party_call', 'care_team', 'patient_report'],
    countsPatientAsks: true,
    ladder: ['route', 'coordinator_booking', 'reminders', 'ehr_attendance', 'clinic_attendance_call', 'patient_ask'],
  },
  prescription_fill: {
    kind: 'prescription_fill',
    verdict: 'invert',
    inversion:
      '"Remind the patient to pick it up" becomes "confirm it is ready and covered, fix what blocks it, tell the patient it is ready."',
    titles: {
      en: {
        title: 'Fill {item}',
        done: 'Your {item} is ready at {place}.',
        reported: 'You told me you have your {item}.',
        ask: 'Were you able to pick up your {item} from {place}?',
        inProgress: 'Checking {item} with the pharmacy',
      },
      es: {
        title: 'Surtir {item}',
        done: 'Ya puede recoger su {item} en {place}.',
        reported: 'Usted me dijo que ya tiene su {item}.',
        ask: '¿Pudo recoger su {item} en {place}?',
        inProgress: 'Revisando {item} con la farmacia',
      },
    },
    allowedVerifiedBy: ['ehr', 'third_party_call', 'care_team', 'patient_report'],
    countsPatientAsks: true,
    ladder: ['ehr_dispense', 'pharmacy_call', 'barrier_proposal', 'prescriber_handoff', 'patient_ask'],
  },
  prior_auth: {
    kind: 'prior_auth',
    verdict: 'invert',
    inversion:
      'Today nobody tells the patient; they find out when scheduling fails. "Submit it, chase it, book when approved."',
    titles: {
      en: {
        title: 'Insurance approval for {label}',
        done: 'Your insurance approved the {label}.',
        reported: 'You told me the {label} was approved.',
        inProgress: 'Getting insurance approval for {label}',
      },
      es: {
        title: 'Aprobación del seguro para {label}',
        done: 'Su seguro aprobó {label}.',
        reported: 'Usted me dijo que {label} fue aprobado.',
        inProgress: 'Pidiendo la aprobación del seguro para {label}',
      },
    },
    allowedVerifiedBy: ['payer', 'care_team'],
    countsPatientAsks: true,
    ladder: ['build_packet', 'pa_submit_proposal', 'pa_inquire', 'clinician_handoff'],
  },
  referral_received: {
    kind: 'referral_received',
    verdict: 'invert',
    inversion: '"Tell the patient to call the specialist" becomes "confirm the office has it and get the slot."',
    titles: {
      en: {
        title: '{place} has the referral',
        done: '{place} has your referral.',
        reported: 'You told me {place} has your referral.',
        inProgress: 'Confirming {place} has the referral',
      },
      es: {
        title: '{place} tiene la referencia',
        done: '{place} ya tiene su referencia.',
        reported: 'Usted me dijo que {place} ya tiene su referencia.',
        inProgress: 'Confirmando que {place} tiene la referencia',
      },
    },
    allowedVerifiedBy: ['third_party_call', 'ehr', 'care_team'],
    countsPatientAsks: true,
    ladder: ['referral_status_call', 'referral_resend_proposal'],
  },
  dme_delivery: {
    kind: 'dme_delivery',
    verdict: 'invert',
    inversion: '"Ask if the scale came" becomes "get the delivery date from the supplier, confirm on the day."',
    titles: {
      en: {
        title: '{item} delivery',
        done: 'Your {item} delivery is set for {when}.',
        reported: 'You told me your {item} arrived.',
        ask: 'Did your {item} arrive?',
        inProgress: 'Getting the {item} delivery date',
      },
      es: {
        title: 'Entrega: {item}',
        done: 'La entrega de su {item} está programada para el {when}.',
        reported: 'Usted me dijo que su {item} ya llegó.',
        ask: '¿Ya le llegó su {item}?',
        inProgress: 'Pidiendo la fecha de entrega de {item}',
      },
    },
    allowedVerifiedBy: ['third_party_call', 'care_team', 'patient_report'],
    countsPatientAsks: true,
    ladder: ['supplier_call', 'patient_confirm'],
  },
  home_health_start: {
    kind: 'home_health_start',
    verdict: 'invert',
    inversion: '"Ask if the nurse came" becomes "get the start date from the agency and confirm it happened."',
    titles: {
      en: {
        title: 'Home nurse visits',
        done: 'Your home nurse visits with {place} have started.',
        reported: 'You told me the nurse came.',
        ask: 'Did the nurse from {place} come to see you?',
        inProgress: 'Getting the home nurse start date',
      },
      es: {
        title: 'Visitas de enfermera en casa',
        done: 'Sus visitas de enfermera con {place} ya empezaron.',
        reported: 'Usted me dijo que la enfermera vino.',
        ask: '¿Ya vino la enfermera de {place} a su casa?',
        inProgress: 'Pidiendo la fecha de inicio de la enfermera en casa',
      },
    },
    allowedVerifiedBy: ['third_party_call', 'care_team', 'patient_report'],
    countsPatientAsks: true,
    ladder: ['agency_call', 'agency_start_check'],
  },
  pending_result: {
    kind: 'pending_result',
    verdict: 'invert',
    inversion:
      'Keep the clinician step (content autonomy stays gated). Invert the chase: the patient no longer calls the office to ask.',
    titles: {
      en: {
        title: '{label} result to the care team',
        done: 'Your care team has your {label} result.',
        reported: 'Your care team has your {label} result.',
        inProgress: 'Watching for the {label} result',
      },
      es: {
        title: 'Resultado de {label} al equipo médico',
        done: 'Su equipo médico ya tiene su resultado de {label}.',
        reported: 'Su equipo médico ya tiene su resultado de {label}.',
        inProgress: 'Esperando el resultado de {label}',
      },
    },
    allowedVerifiedBy: ['ehr', 'care_team'],
    countsPatientAsks: true,
    ladder: ['ehr_reread', 'result_reviewed_proposal'],
  },
  records_to_pcp: {
    kind: 'records_to_pcp',
    verdict: 'invert',
    inversion: '"Bring your papers to your doctor" becomes "make sure the doctor\'s office already has them."',
    titles: {
      en: {
        title: 'Hospital summary to {place}',
        done: '{place} has your hospital summary.',
        reported: 'You told me {place} has your hospital summary.',
        inProgress: 'Sending the hospital summary to {place}',
      },
      es: {
        title: 'Resumen del hospital a {place}',
        done: '{place} ya tiene el resumen de su hospitalización.',
        reported: 'Usted me dijo que {place} ya tiene el resumen de su hospitalización.',
        inProgress: 'Enviando el resumen del hospital a {place}',
      },
    },
    allowedVerifiedBy: ['third_party_call', 'care_team'],
    countsPatientAsks: true,
    ladder: ['fold_into_booking', 'records_call', 'records_send_proposal'],
  },
  coverage_active: {
    kind: 'coverage_active',
    verdict: 'invert',
    inversion: '"Ask the patient about insurance" becomes "ask the payer; ask the patient only if the payer says inactive."',
    titles: {
      en: {
        title: 'Insurance is active',
        done: 'Your insurance is active.',
        reported: 'You told me your insurance is the same.',
        ask: 'Has your health insurance changed recently?',
        inProgress: 'Checking insurance with the payer',
      },
      es: {
        title: 'El seguro está activo',
        done: 'Su seguro médico está activo.',
        reported: 'Usted me dijo que su seguro es el mismo.',
        ask: '¿Cambió su seguro médico recientemente?',
        inProgress: 'Revisando el seguro con la aseguradora',
      },
    },
    allowedVerifiedBy: ['payer', 'care_team'],
    countsPatientAsks: true,
    ladder: ['eligibility_check', 'coverage_conflict_handoff'],
  },
  transport: {
    kind: 'transport',
    verdict: 'invert',
    inversion: '"Tell the patient to find a ride" becomes "book the ride and tell them the pickup time."',
    titles: {
      en: {
        title: 'Ride to {label}',
        done: 'Your ride to your {label} visit is booked for {when}.',
        reported: 'You told me you have a ride.',
        ask: 'Do you have a ride to your {label} visit?',
        inProgress: 'Booking a ride to {label}',
      },
      es: {
        title: 'Transporte a {label}',
        done: 'Su transporte a la cita de {label} está reservado para el {when}.',
        reported: 'Usted me dijo que ya tiene transporte.',
        ask: '¿Tiene cómo llegar a su cita de {label}?',
        inProgress: 'Reservando transporte a {label}',
      },
    },
    allowedVerifiedBy: ['third_party_call', 'care_team', 'patient_report'],
    countsPatientAsks: true,
    ladder: ['benefit_check', 'ride_booking_proposal', 'ride_line_call'],
  },
  instructions_understood: {
    kind: 'instructions_understood',
    verdict: 'keep',
    inversion: 'Keep. The patient speaking is the point.',
    titles: {
      en: {
        title: 'Discharge instructions understood',
        done: 'You explained your discharge instructions back to me.',
        reported: 'You told me you understand your instructions.',
        inProgress: 'Going over the discharge instructions',
      },
      es: {
        title: 'Instrucciones de alta entendidas',
        done: 'Usted me explicó sus instrucciones de alta.',
        reported: 'Usted me dijo que entiende sus instrucciones.',
        inProgress: 'Repasando las instrucciones de alta',
      },
    },
    allowedVerifiedBy: ['teach_back', 'care_team'],
    countsPatientAsks: false,
    ladder: ['teach_back'],
  },
};

export function kindSpec(kind: CareLoopKind): CareLoopKindSpec {
  return CARE_LOOP_KIND_SPECS[kind];
}

/** Fill `{placeholder}`s; a missing value becomes a plain generic word, never a literal token. */
export function renderLoopTemplate(template: string, params: Record<string, string | undefined>, language: CareLoopLanguage): string {
  const fallback: Record<string, Record<CareLoopLanguage, string>> = {
    label: { en: 'follow-up', es: 'seguimiento' },
    place: { en: 'the office', es: 'la oficina' },
    item: { en: 'medicine', es: 'medicina' },
    when: { en: 'the scheduled time', es: 'la hora programada' },
  };
  return template.replace(/\{(\w+)\}/g, (_, key: string) => {
    const value = params[key];
    if (value && value.trim()) return value.trim();
    return fallback[key]?.[language] ?? '';
  });
}
