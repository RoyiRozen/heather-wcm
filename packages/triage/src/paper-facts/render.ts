/**
 * Paper facts: the "FROM THE DISCHARGE PAPERS" prompt block (PLAN section 3.7,
 * plus the program's D7 delta: KEEP TAKING medicines are never walked through,
 * only answered when asked).
 *
 * Pure and deterministic: the same input gives the same bytes. No clock, no env,
 * no I/O. Every value is printed as stored, except a medicine's name, strength
 * and other names, which get the speakable case (all-capital brand words of 4 or
 * more letters become title case, and the units MG, MEQ, ML, MCG become mg, mEq,
 * mL, mcg). The rule lines are fixed text: no value ever enters them.
 *
 * Owner: Agent B (Wave 1).
 */
import { DEFAULT_PATIENT_TIMEZONE, localDayKey } from '../../../storage/src/lib/local-time';
import { foldText, hasPhrase } from '../enrollment-scan/text-match';
import { FIXED_NUMBERS } from '../where-to-go/types';
import type {
  DischargePaperFacts,
  PaperFollowUp,
  PaperHelpContact,
  PaperMedication,
  PaperMedicationAction,
  PaperOtherContact,
  PaperPharmacy,
  PaperScheduleSlot,
} from './types';

export interface PaperFactsBlockInput {
  facts: DischargePaperFacts;
  today: string; // YYYY-MM-DD, patient-local
  language: 'en' | 'es';
  channel: 'voice' | 'sms';
  setting: 'in_ed' | 'at_home';
  patientFirstName?: string;
  medicineLookupAvailable: boolean; // lookup_medicine is in this call's tool list
  /** The patient's time zone, for the header's read date. Absent = DEFAULT_PATIENT_TIMEZONE. */
  timeZone?: string;
}

type Lang = 'en' | 'es';

// ============================================================================
// Words
// ============================================================================

const ACTION_WORDS: Record<Lang, Record<PaperMedicationAction, string>> = {
  en: { start: 'START', change: 'CHANGE', continue: 'KEEP TAKING', stop: 'STOP', unknown: 'LISTED' },
  es: { start: 'EMPEZAR', change: 'CAMBIAR', continue: 'SEGUIR TOMANDO', stop: 'DEJAR DE TOMAR', unknown: 'EN LA LISTA' },
};

const SLOT_WORDS: Record<Lang, Record<PaperScheduleSlot, string>> = {
  en: { morning: 'Morning', noon: 'Around Noon', evening: 'Evening', bedtime: 'Bedtime', as_needed: 'As Needed' },
  es: { morning: 'mañana', noon: 'mediodía', evening: 'tarde', bedtime: 'al acostarse', as_needed: 'según sea necesario' },
};

const MONTHS: Record<Lang, string[]> = {
  en: ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'],
  es: ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'],
};

const WEEKDAYS: Record<Lang, string[]> = {
  en: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],
  es: ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'],
};

interface Labels {
  header: (owner: string | undefined, readDate: string) => string;
  intro: string;
  medicines: string;
  alsoCalled: string;
  or: string;
  markedFor: string;
  purpose: string;
  whatChanged: string;
  note: string;
  signedBy: string;
  lastGiven: string;
  lastGivenOn: string;
  pickUpAt: string;
  pharmacies: string;
  phone: string;
  listedThere: string;
  visits: string;
  withWho: string;
  at: string;
  passed: string;
  today: string;
  place: string;
  when: string;
  reason: string;
  referrals: string;
  referralReason: string;
  noPhone: string;
  help: string;
  helpLine: Record<PaperHelpContact['purpose'], (label: string, phone: string) => string>;
  others: string;
  rulesHeader: string;
}

const LABELS: Record<Lang, Labels> = {
  en: {
    header: (owner, readDate) =>
      `=== FROM THE DISCHARGE PAPERS (copied from ${owner ? `${owner}'s own papers` : "the patient's own papers"}, read ${readDate}) ===`,
    intro:
      'These lines were shared with you for this conversation. Answer from them first and say "your papers say". Never say you can\'t see something that is listed here.',
    medicines: "MEDICINES, in the papers' own groups:",
    alsoCalled: 'also called',
    or: ' or ',
    markedFor: 'Marked for',
    purpose: 'For',
    whatChanged: 'What changed',
    note: 'Note',
    signedBy: 'Signed by',
    lastGiven: 'Last given in the hospital',
    lastGivenOn: 'on',
    pickUpAt: 'Pick up at',
    pharmacies: 'PICK UP MEDICINES:',
    phone: 'Phone',
    listedThere: 'The papers list there',
    visits: 'FOLLOW-UP VISITS (with a date on the papers):',
    withWho: 'With',
    at: 'at',
    passed: 'This date has passed.',
    today: 'This is today.',
    place: 'Place',
    when: 'When',
    reason: 'Reason',
    referrals: 'REFERRALS (no date on the papers):',
    referralReason: 'reason',
    noPhone: 'The papers give no phone number for it.',
    help: 'WHERE TO GET HELP (one line per number, in page order):',
    helpLine: {
      questions: (label, phone) => `For questions, concerns or test results: ${label}, ${phone}.`,
      hospital_main: (_label, phone) => `Main hospital number: ${phone}.`,
      patient_services: (_label, phone) => `Patient services: ${phone}.`,
      care_coordination: (_label, phone) => `Care coordination or social work: ${phone}.`,
      other: (label, phone) => `${label}: ${phone}.`,
    },
    others: 'OTHER CONTACTS ON THE PAPERS:',
    rulesHeader: 'HOW TO USE THESE LINES:',
  },
  es: {
    header: (owner, readDate) =>
      `=== DE LOS PAPELES DE ALTA (copiado de ${owner ? `los papeles de ${owner}` : 'los papeles del paciente'}, leídos el ${readDate}) ===`,
    intro:
      'Estas líneas se compartieron contigo para esta conversación. Responde primero con ellas y di "sus papeles dicen". Nunca digas que no puedes ver algo que aparece aquí.',
    medicines: 'MEDICAMENTOS, en los grupos de los papeles:',
    alsoCalled: 'también llamado',
    or: ' o ',
    markedFor: 'Marcado para',
    purpose: 'Para',
    whatChanged: 'Qué cambió',
    note: 'Nota',
    signedBy: 'Firmado por',
    lastGiven: 'Última dosis en el hospital',
    lastGivenOn: 'el',
    pickUpAt: 'Recoger en',
    pharmacies: 'DÓNDE RECOGER LOS MEDICAMENTOS:',
    phone: 'Teléfono',
    listedThere: 'Los papeles indican allí',
    visits: 'CITAS DE SEGUIMIENTO (con fecha en los papeles):',
    withWho: 'Con',
    at: 'a las',
    passed: 'Esta fecha ya pasó.',
    today: 'Es hoy.',
    place: 'Lugar',
    when: 'Cuándo',
    reason: 'Motivo',
    referrals: 'REFERENCIAS (sin fecha en los papeles):',
    referralReason: 'motivo',
    noPhone: 'Los papeles no dan un número de teléfono para esto.',
    help: 'DÓNDE PEDIR AYUDA (una línea por número, en el orden de los papeles):',
    helpLine: {
      questions: (label, phone) => `Para preguntas, inquietudes o resultados de pruebas: ${label}, ${phone}.`,
      hospital_main: (_label, phone) => `Número principal del hospital: ${phone}.`,
      patient_services: (_label, phone) => `Servicios al paciente: ${phone}.`,
      care_coordination: (_label, phone) => `Coordinación de cuidados o trabajo social: ${phone}.`,
      other: (label, phone) => `${label}: ${phone}.`,
    },
    others: 'OTROS CONTACTOS EN LOS PAPELES:',
    rulesHeader: 'CÓMO USAR ESTAS LÍNEAS:',
  },
};

// ============================================================================
// The rule lines (fixed text; D7 rules 4 and 5)
// ============================================================================

interface RuleOptions {
  setting: 'in_ed' | 'at_home';
  channel: 'voice' | 'sms';
  medicineLookupAvailable: boolean;
  /**
   * True when the papers list medicines but group none of them (every action
   * `unknown`, e.g. plain ED papers): rule 4 then reads each LISTED line.
   */
  ungrouped?: boolean;
}

function rulesEn({ setting, channel, medicineLookupAvailable, ungrouped }: RuleOptions): string[] {
  const inEd = setting === 'in_ed';
  const askSomeone = inEd ? 'ask their nurse before they leave' : 'ask their doctor or pharmacist';
  const rules = [
    '1. Answer from these lines first, in plain words, and say "your papers say". For anything printed here, this comes before any rule that says to ask the nurse, to call the doctor\'s office, or to say you cannot see something.',
    `2. The medicine list in THIS PATIENT'S DISCHARGE INSTRUCTIONS above is the one they were given (call it 'your discharge instructions'). If that list and these lines give different instructions for the same medicine (a different dose, or START in one and STOP in the other), answer from that list and say the papers read differently, so ${
      inEd ? 'their nurse should confirm before they leave' : 'their doctor or pharmacist should confirm'
    }. A medicine that appears only in these lines is fine to use; STOP medicines usually appear only here.`,
    '3. Other names: say "your papers call it" and the other name from these lines. Who signed a medicine and when it was last given: read them from its line ("your papers say it was signed by" and the name, "and the last dose given in the hospital was" and the dose, date and time).',
    ungrouped
      ? '4. Their papers do not group the medicines. When you go over the medicines, read each LISTED line as printed, and do not say whether a medicine is new or one they already take.'
      : '4. When you go over the medicines, go over the START and CHANGE lines, and also cover each STOP medicine: name it with its strength and its other name and say the papers say to stop taking it. Do not walk through the KEEP TAKING or LISTED lines; answer about them only when asked (rule 5).',
    `5. "Should I keep taking X?" When rule 2 does not apply: if X is under START or CHANGE, say what its line says. If X is under STOP, say "your papers say to stop taking X". If X is under KEEP TAKING and its line has a Note or What changed, say what its line says, including the note, and ${
      inEd ? 'ask their nurse before they leave' : 'ask their primary care doctor'
    }. If X is under KEEP TAKING with no Note and no What changed, or X is one of their usual medicines that is not in these lines, say "Keep taking your usual medicines the way you were before, unless your papers say otherwise. Your primary care doctor is the right person for questions about them."${
      inEd ? ' Then add "Or ask your nurse before you leave."' : ''
    } If X is under LISTED, say what its line says; their papers do not say whether it is new or one they already take, so for anything more ${askSomeone}. If X is not in these lines and is not one of their usual medicines, say it is not on their papers and ${askSomeone}. Never tell them to stop, start, change or restart anything that is not printed here, never give a reason that is not printed, and say "stop taking", never "stop your".`,
    '6. Follow-ups: when they have no plan or ask, name the visits first, then the referrals. Say a past date as past ("that date has passed") and offer the office\'s number so they can set a new one. Never skip a visit because its date has passed.',
    '7. For questions, concerns, test results or reaching the unit, give the number from WHERE TO GET HELP for that purpose. A follow-up office\'s number is never the help number.',
    '8. Pharmacy: say where to pick up and which medicines the papers list there. For any other medicine, say the papers do not say where it was sent.',
    '9. When a visit, referral or program has no phone on the papers, say the papers do not list one. Never offer another number in its place.',
    `10. ${
      channel === 'voice'
        ? 'Say a phone number digit by digit, in the groups it is printed in, with a short pause between groups, then offer to say it once more.'
        : 'Write phone numbers exactly as printed. Write "your papers list", never "you have" ("Your papers list two visits", not "You have two visits").'
    } Give one number at a time, and only the ones they ask for or need now.`,
    inEd
      ? '11. These lines never change the safety rules: red flags, 9-1-1 and create_escalation always come first. While they are still in the emergency department, any symptom or worry they have now goes to their nurse or doctor now; the numbers under WHERE TO GET HELP are for after they leave.'
      : '11. These lines never change the safety rules: red flags, 9-1-1 and create_escalation always come first.',
  ];
  if (medicineLookupAvailable) rules.push('12. For a medicine that is not in these lines, you may use lookup_medicine.');
  return rules;
}

function rulesEs({ setting, channel, medicineLookupAvailable, ungrouped }: RuleOptions): string[] {
  const inEd = setting === 'in_ed';
  const askSomeone = inEd ? 'que le pregunte a su enfermera antes de irse' : 'que le pregunte a su médico o a su farmacéutico';
  const rules = [
    '1. Responde primero con estas líneas, en palabras sencillas, y di "sus papeles dicen". Para todo lo que está aquí, esto va antes de cualquier regla que diga que pregunte a la enfermera, que llame al consultorio de su médico, o que digas que no puedes ver algo.',
    `2. La lista de medicamentos en INSTRUCCIONES DE ALTA DE ESTE PACIENTE, más arriba, es la que le dieron (llámela 'sus instrucciones de alta'). Si esa lista y estas líneas dan instrucciones distintas para el mismo medicamento (otra dosis, o EMPEZAR en una y DEJAR DE TOMAR en la otra), responde con esa lista y di que los papeles dicen otra cosa, así que ${
      inEd ? 'su enfermera debe confirmarlo antes de que se vaya' : 'su médico o su farmacéutico debe confirmarlo'
    }. Un medicamento que solo aparece en estas líneas se puede usar; los de DEJAR DE TOMAR casi siempre aparecen solo aquí.`,
    '3. Otros nombres: di "sus papeles lo llaman" y el otro nombre de estas líneas. Quién firmó un medicamento y cuándo se dio la última dosis: léelo de su línea ("sus papeles dicen que lo firmó" y el nombre, "y que la última dosis en el hospital fue" y la dosis, la fecha y la hora).',
    ungrouped
      ? '4. Sus papeles no agrupan los medicamentos. Cuando repases los medicamentos, lee cada línea de EN LA LISTA tal como está escrita, y no digas si un medicamento es nuevo o uno que ya toma.'
      : '4. Cuando repases los medicamentos, repasa las líneas de EMPEZAR y CAMBIAR, e incluye también cada uno de DEJAR DE TOMAR: nómbralo con su dosis y su otro nombre y di que los papeles dicen que deje de tomarlo. No repases las líneas de SEGUIR TOMANDO ni de EN LA LISTA; responde sobre ellas solo si te preguntan (regla 5).',
    `5. "¿Sigo tomando X?" Cuando la regla 2 no aplica: si X está en EMPEZAR o CAMBIAR, di lo que dice su línea. Si X está en DEJAR DE TOMAR, di "sus papeles dicen que deje de tomar X". Si X está en SEGUIR TOMANDO y su línea tiene una Nota o un Qué cambió, di lo que dice su línea, incluida la nota, y ${
      inEd ? 'que le pregunte a su enfermera antes de irse' : 'que le pregunte a su médico de atención primaria'
    }. Si X está en SEGUIR TOMANDO sin Nota ni Qué cambió, o X es uno de sus medicamentos de siempre que no está en estas líneas, di "Siga tomando sus medicamentos de siempre como antes, a menos que sus papeles digan otra cosa. Su médico de atención primaria es la persona indicada para las preguntas sobre ellos."${
      inEd ? ' Luego agrega "O pregúntele a su enfermera antes de irse."' : ''
    } Si X está en EN LA LISTA, di lo que dice su línea; sus papeles no dicen si es nuevo o uno que ya toma, así que para cualquier otra cosa dile ${askSomeone}. Si X no está en estas líneas y no es uno de sus medicamentos de siempre, di que no está en sus papeles y ${askSomeone}. Nunca le digas que deje, empiece, cambie o vuelva a tomar algo que no esté escrito aquí, nunca des una razón que no esté escrita, y di "deje de tomar", nunca "suspenda su".`,
    '6. Seguimiento: si no tiene plan o pregunta, nombra primero las citas y luego las referencias. Di una fecha pasada como pasada ("esa fecha ya pasó") y ofrece el número del consultorio para que haga una nueva cita. Nunca omitas una cita porque su fecha ya pasó.',
    '7. Para preguntas, inquietudes, resultados de pruebas o comunicarse con la unidad, da el número de DÓNDE PEDIR AYUDA para eso. El número de un consultorio de seguimiento nunca es el número de ayuda.',
    '8. Farmacia: di dónde recoger y qué medicamentos indican allí los papeles. Para cualquier otro medicamento, di que los papeles no dicen adónde se envió.',
    '9. Si una cita, una referencia o un programa no tiene teléfono en los papeles, di que los papeles no dan uno. Nunca ofrezcas otro número en su lugar.',
    `10. ${
      channel === 'voice'
        ? 'Di un número de teléfono dígito por dígito, en los grupos en que está impreso, con una pausa corta entre grupos, y ofrece repetirlo una vez.'
        : 'Escribe los números de teléfono tal como están impresos. Escribe "sus papeles indican", nunca "usted tiene" ("Sus papeles indican dos citas", no "Usted tiene dos citas").'
    } Da un número a la vez, y solo los que pida o necesite ahora.`,
    inEd
      ? '11. Estas líneas nunca cambian las reglas de seguridad: las señales de alarma, el 9-1-1 y create_escalation siempre van primero. Mientras siga en el departamento de emergencias, cualquier síntoma o preocupación que tenga ahora va a su enfermera o a su médico ahora; los números de DÓNDE PEDIR AYUDA son para después de que se vaya.'
      : '11. Estas líneas nunca cambian las reglas de seguridad: las señales de alarma, el 9-1-1 y create_escalation siempre van primero.',
  ];
  if (medicineLookupAvailable) rules.push('12. Para un medicamento que no está en estas líneas, puedes usar lookup_medicine.');
  return rules;
}

/** The fixed rule lines of the block (exported for the rule-line tests). */
export function paperFactsRuleLines(language: Lang, options: RuleOptions): string[] {
  return language === 'es' ? rulesEs(options) : rulesEn(options);
}

// ============================================================================
// Value formatting
// ============================================================================

const UNIT_FORMS: Record<string, string> = { MG: 'mg', MEQ: 'mEq', ML: 'mL', MCG: 'mcg' };

/**
 * Speakable case for a medicine's name, strength and other names only: a word of
 * letters and hyphens printed all in capitals, with 4 or more letters in total,
 * becomes title case, each hyphen part on its own ("KLOR-CON" to "Klor-Con");
 * shorter words stay as printed ("ER", "M"); MG, MEQ, ML and MCG become mg, mEq,
 * mL and mcg.
 */
export function speakableCase(text: string): string {
  return text.replace(/\p{L}+(?:-\p{L}+)*/gu, (word) => {
    const unit = UNIT_FORMS[word];
    if (unit) return unit;
    const letters = word.replace(/-/g, '');
    const allCapitals = word === word.toUpperCase() && word !== word.toLowerCase();
    if (!allCapitals || [...letters].length < 4) return word;
    return word
      .split('-')
      .map((part) => {
        const chars = [...part];
        return chars.length ? chars[0] + chars.slice(1).join('').toLowerCase() : part;
      })
      .join('-');
  });
}

/** One sentence: trimmed, ending with exactly one period (a printed final period is not doubled). */
function sentence(text: string): string {
  const t = text.trim();
  return /[.!?]$/.test(t) ? t : `${t}.`;
}

function capitalizeFirst(text: string): string {
  const t = text.trim();
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : t;
}

interface DateParts {
  year: number;
  month: number; // 1 to 12
  day: number;
}

function parseYmd(ymd: string): DateParts | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
  return { year, month, day };
}

/** "October 16, 2026" / "16 de octubre de 2026". An unreadable date is printed as stored. */
export function formatPaperLongDate(ymd: string, language: Lang): string {
  const p = parseYmd(ymd);
  if (!p) return ymd;
  const month = MONTHS[language][p.month - 1];
  return language === 'es' ? `${p.day} de ${month} de ${p.year}` : `${month} ${p.day}, ${p.year}`;
}

/**
 * "Tuesday, September 22, 2026" / "martes 22 de septiembre de 2026". The weekday
 * comes from the date's own parts (UTC arithmetic), never a time zone shift.
 */
export function formatPaperVisitDate(ymd: string, language: Lang): string {
  const p = parseYmd(ymd);
  if (!p) return ymd;
  const weekday = WEEKDAYS[language][new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay()];
  return language === 'es' ? `${weekday} ${formatPaperLongDate(ymd, 'es')}` : `${weekday}, ${formatPaperLongDate(ymd, 'en')}`;
}

/**
 * True when the papers list medicines but group none of them (every action is
 * `unknown`, as on plain ED papers). No medicines at all is not "ungrouped".
 */
export function paperMedicinesUngrouped(facts: Pick<DischargePaperFacts, 'medications'>): boolean {
  return facts.medications.length > 0 && facts.medications.every((m) => m.action === 'unknown');
}

/** The action word a medicine line starts with ("START", "KEEP TAKING", "DEJAR DE TOMAR"). */
export function paperActionWord(action: PaperMedicationAction, language: Lang): string {
  return ACTION_WORDS[language][action];
}

function readDateOf(readAt: string, timeZone: string | undefined): string {
  const at = new Date(readAt);
  if (Number.isNaN(at.getTime())) return readAt.slice(0, 10);
  try {
    return localDayKey(at, timeZone || DEFAULT_PATIENT_TIMEZONE);
  } catch {
    return localDayKey(at, DEFAULT_PATIENT_TIMEZONE);
  }
}

// ============================================================================
// Lines
// ============================================================================

function medicineLine(m: PaperMedication, language: Lang): string {
  const l = LABELS[language];
  let head = `- ${ACTION_WORDS[language][m.action]}: ${speakableCase(m.name)}`;
  if (m.strength) head += ` ${speakableCase(m.strength)}`;
  if (m.commonNames.length > 0) head += `, ${l.alsoCalled} ${m.commonNames.map(speakableCase).join(l.or)}`;
  head = sentence(head);

  const parts: string[] = [];
  if (m.instructions) parts.push(m.instructions);
  if (m.schedule && m.schedule.length > 0) {
    parts.push(`${l.markedFor}: ${m.schedule.map((slot) => SLOT_WORDS[language][slot]).join(', ')}`);
  }
  if (m.duration && !(m.instructions && hasPhrase(foldText(m.instructions), m.duration))) {
    parts.push(capitalizeFirst(m.duration));
  }
  if (m.purpose) parts.push(`${l.purpose}: ${m.purpose}`);
  if (m.whatChanged) parts.push(`${l.whatChanged}: ${m.whatChanged}`);
  if (m.note) parts.push(`${l.note}: ${m.note}`);
  if (m.signedBy) parts.push(`${l.signedBy}: ${m.signedBy}`);
  const dose = m.lastGiven?.dose;
  const at = m.lastGiven?.at;
  if (dose && at) parts.push(`${l.lastGiven}: ${dose} ${l.lastGivenOn} ${at}`);
  else if (dose) parts.push(`${l.lastGiven}: ${dose}`);
  else if (at) parts.push(`${l.lastGiven} ${l.lastGivenOn} ${at}`);
  if (m.pharmacyName) parts.push(`${l.pickUpAt}: ${m.pharmacyName}`);
  return [head, ...parts.map(sentence)].join(' ');
}

function pharmacyLine(p: PaperPharmacy, language: Lang): string {
  const l = LABELS[language];
  const parts = [sentence(`- ${[p.name, p.address].filter(Boolean).join(', ')}`)];
  if (p.phone) parts.push(sentence(`${l.phone}: ${p.phone}`));
  if (p.medications.length > 0) parts.push(sentence(`${l.listedThere}: ${p.medications.join(', ')}`));
  return parts.join(' ');
}

function visitLine(f: PaperFollowUp, today: string, language: Lang): string {
  const l = LABELS[language];
  const who = f.provider ?? f.title ?? f.place ?? f.department ?? (language === 'es' ? 'su cita' : 'their follow-up');
  const date = f.date ?? '';
  let head = `- ${l.withWho} ${who}, ${formatPaperVisitDate(date, language)}`;
  if (f.time) head += ` ${l.at} ${f.time}`;
  head = sentence(head);
  if (date && date < today) head += ` ${l.passed}`;
  else if (date && date === today) head += ` ${l.today}`;

  const parts: string[] = [];
  const place = [f.place, f.address].filter(Boolean).join(', ');
  if (place) parts.push(`${l.place}: ${place}`);
  if (f.window) parts.push(`${l.when}: ${f.window}`);
  if (f.phone) parts.push(`${l.phone}: ${f.phone}`);
  if (f.reason) parts.push(`${l.reason}: ${f.reason}`);
  for (const note of f.notes) parts.push(note);
  return [head, ...parts.map(sentence)].join(' ');
}

function referralLine(f: PaperFollowUp, language: Lang): string {
  const l = LABELS[language];
  // Lead with the department or title; with neither, lead with the provider
  // (or the place) and do not repeat it after the colon.
  let lead: string;
  let who: string | undefined;
  if (f.department || f.title) {
    lead = (f.department ?? f.title) as string;
    who = f.provider ?? f.place;
  } else if (f.provider) {
    lead = f.provider;
    who = f.place;
  } else if (f.place) {
    lead = f.place;
    who = undefined;
  } else {
    lead = language === 'es' ? 'Referencia' : 'Referral';
    who = undefined;
  }
  const reason = f.reason ? `, ${l.referralReason}: ${f.reason}` : '';
  const afterColon = [who, f.address].filter(Boolean).join(', ');
  const head = sentence(`- ${lead}${reason}${afterColon ? `: ${afterColon}` : ''}`);

  const parts: string[] = [];
  if (f.window) parts.push(sentence(`${l.when}: ${f.window}`));
  parts.push(f.phone ? sentence(`${l.phone}: ${f.phone}`) : l.noPhone);
  for (const note of f.notes) parts.push(sentence(note));
  return [head, ...parts].join(' ');
}

/**
 * A poison center on the papers (program invariant 2): the numbers block never
 * lists a papers' poison number (it keeps only Poison Control's fixed one), so
 * the block never prints it either. Same test as the numbers block's label rule.
 */
const POISON_LABEL = /poison|envenenam/i;

/** A help contact whose label names a poison center. */
export function isPaperPoisonHelpContact(c: Pick<PaperHelpContact, 'label'>): boolean {
  return POISON_LABEL.test(c.label ?? '');
}

/** An other contact whose name or place names a poison center. */
export function isPaperPoisonOtherContact(c: Pick<PaperOtherContact, 'name' | 'place'>): boolean {
  return POISON_LABEL.test(c.name ?? '') || POISON_LABEL.test(c.place ?? '');
}

/** What stands in for a poison center on the papers: Poison Control's fixed number, printed once at most. */
const POISON_CONTROL_LINE: Record<Lang, string> = {
  en: `- Poison Control: ${FIXED_NUMBERS.poisonControl}.`,
  es: `- Control de Envenenamientos (Poison Control): ${FIXED_NUMBERS.poisonControl}.`,
};

function helpLine(c: PaperHelpContact, language: Lang): string {
  return `- ${LABELS[language].helpLine[c.purpose](c.label, c.phone)}`;
}

function otherContactLine(c: PaperOtherContact, language: Lang): string {
  void language;
  return `- ${[c.name, c.place].filter(Boolean).join(', ')}: ${c.phone}.`;
}

// ============================================================================
// The block
// ============================================================================

/** The papers block, English or Spanish. Same input, same bytes. */
export function buildPaperFactsBlock(input: PaperFactsBlockInput): string {
  const language: Lang = input.language === 'es' ? 'es' : 'en';
  const l = LABELS[language];
  const { facts } = input;
  const owner = input.patientFirstName?.trim() || undefined;
  const readDate = formatPaperLongDate(readDateOf(facts.readAt, input.timeZone), language);

  const lines: string[] = [l.header(owner, readDate), l.intro];

  if (facts.medications.length > 0) {
    lines.push(l.medicines, ...facts.medications.map((m) => medicineLine(m, language)));
  }
  if (facts.pharmacies.length > 0) {
    lines.push(l.pharmacies, ...facts.pharmacies.map((p) => pharmacyLine(p, language)));
  }
  const visits = facts.followUps.filter((f) => Boolean(f.date));
  const referrals = facts.followUps.filter((f) => !f.date);
  if (visits.length > 0) {
    lines.push(l.visits, ...visits.map((f) => visitLine(f, input.today, language)));
  }
  if (referrals.length > 0) {
    lines.push(l.referrals, ...referrals.map((f) => referralLine(f, language)));
  }
  // A poison center's own number is never printed; Poison Control's fixed
  // number stands in for it, once, where the first one appears.
  let poisonShown = false;
  const poisonOnce = (): string[] => {
    if (poisonShown) return [];
    poisonShown = true;
    return [POISON_CONTROL_LINE[language]];
  };
  const helpLines = facts.helpContacts.flatMap((c) => (isPaperPoisonHelpContact(c) ? poisonOnce() : [helpLine(c, language)]));
  const otherLines = facts.otherContacts.flatMap((c) =>
    isPaperPoisonOtherContact(c) ? poisonOnce() : [otherContactLine(c, language)]
  );
  if (helpLines.length > 0) lines.push(l.help, ...helpLines);
  if (otherLines.length > 0) lines.push(l.others, ...otherLines);
  lines.push(
    l.rulesHeader,
    ...paperFactsRuleLines(language, {
      setting: input.setting,
      channel: input.channel,
      medicineLookupAvailable: input.medicineLookupAvailable,
      ungrouped: paperMedicinesUngrouped(facts),
    })
  );
  return lines.join('\n');
}
