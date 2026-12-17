/**
 * FEATURE_DISCHARGE_PHOTOS: every patient-facing string of the discharge-photo
 * loop (plan 3.10), English and Spanish, plus the builders that fill the slots.
 *
 * Pure: no I/O. Use ONLY these strings in texts to patients. Rules they keep
 * (pinned in __tests__/copy.test.ts):
 * - no em or en dashes;
 * - no "you have", except inside a word-for-word quote of the patient's own
 *   paperwork that passed verification (passed to the guardrails as
 *   verifiedQuotes);
 * - never say a photo "shows", "means", "confirms" or "looks like";
 * - at most one question;
 * - at most PATIENT_TEXT_MAX_CHARS, except FOLLOWUP_ANSWER (FOLLOWUP_MAX_CHARS).
 *
 * Spanish uses the formal "usted", like the photo-policy strings, except
 * QR_INVITE, which ends the informal ("tú") QR heads-up text.
 */
import {
  FOLLOWUP_ITEM_MAX_CHARS,
  FOLLOWUP_MAX_CHARS,
  FOLLOWUP_MAX_ITEMS,
  type MedDirective,
  type PageIssue,
  type PhotoFact,
  type PhotoLanguage,
  type PhotoTopic,
  type PromptSummary,
} from './types';

export type CopyKey =
  | 'ACK_READING'
  | 'ACK_ON_CALL'
  | 'SMS_ASK'
  | 'FOLLOWUP_ANSWER_MORE'
  | 'FOLLOWUP_CANT_TEXT'
  | 'HEIC_RETAKE'
  | 'HELD_MISMATCH'
  | 'FAILED'
  | 'NOT_PAPERWORK'
  | 'OVER_LIMIT'
  | 'QR_INVITE';

/** The fixed strings (no slots). */
export const COPY: Record<PhotoLanguage, Record<CopyKey, string>> = {
  en: {
    ACK_READING: "Got it, thank you. I'm reading your paperwork now and will text you back in a minute or two.",
    ACK_ON_CALL: "Got it, thank you. Let's go over it on the phone.",
    SMS_ASK: 'Are your discharge papers handy? If so, reply to this text with a photo of each page.',
    FOLLOWUP_ANSWER_MORE: 'I can go over the rest any time.',
    FOLLOWUP_CANT_TEXT:
      'Thanks, I read your discharge papers. That part is best gone over with your care team or the clinic listed on your papers.',
    HEIC_RETAKE: "Thanks for the photo. I can't open this photo format. Could you send a screenshot of it instead?",
    HELD_MISMATCH:
      "Thanks for sending these. The name on these papers doesn't match my records, so I can't use them. I've asked your care team to take a look.",
    FAILED: "Thanks for sending this. I wasn't able to read it, so I've asked your care team to take a look.",
    NOT_PAPERWORK:
      "Thanks. I couldn't find any printed words to read in that photo. If you meant to send your discharge papers, could you send a photo of a printed page?",
    OVER_LIMIT: "I've got a lot of pages already, thank you. I'll go through those first.",
    QR_INVITE: 'If your discharge papers are handy, you can text a photo of each page to this number',
  },
  es: {
    ACK_READING: 'Recibido, gracias. Estoy leyendo sus papeles ahora y le escribo en uno o dos minutos.',
    ACK_ON_CALL: 'Recibido, gracias. Lo revisamos juntos por teléfono.',
    SMS_ASK: '¿Tiene a mano sus papeles de alta? Si es así, responda a este mensaje con una foto de cada página.',
    FOLLOWUP_ANSWER_MORE: 'Puedo repasar el resto cuando quiera.',
    FOLLOWUP_CANT_TEXT:
      'Gracias, ya leí sus papeles de alta. Es mejor revisar esa parte con su equipo de atención o con la clínica que aparece en sus papeles.',
    HEIC_RETAKE:
      'Gracias por la foto. No puedo abrir este formato de foto. ¿Puede enviarme una captura de pantalla de la foto?',
    HELD_MISMATCH:
      'Gracias por enviarlos. El nombre en estos papeles no coincide con mis registros, así que no puedo usarlos. Le pedí a su equipo de atención que los revise.',
    FAILED: 'Gracias por enviarlo. No pude leerlo, así que le pedí a su equipo de atención que lo revise.',
    NOT_PAPERWORK:
      'Gracias. No encontré palabras impresas para leer en esa foto. Si quería enviar sus papeles de alta, ¿puede enviar una foto de una página impresa?',
    OVER_LIMIT: 'Ya tengo muchas páginas, gracias. Primero voy a revisar esas.',
    QR_INVITE: 'Si tienes a mano tus papeles de alta, puedes enviar una foto de cada página a este número',
  },
};

/** The templates with slots; fill them only through the builders below. */
export const TEMPLATES: Record<
  PhotoLanguage,
  {
    REQUEST_SMS_NAMED: string;
    REQUEST_SMS_UNNAMED: string;
    FOLLOWUP_SUMMARY: string;
    FOLLOWUP_SUMMARY_NO_SECTIONS: string;
    FOLLOWUP_ANSWER: string;
    NOT_FOUND: string;
    RETAKE: string;
  }
> = {
  en: {
    REQUEST_SMS_NAMED:
      'Hi {firstName}, this is Heather. Reply to this text with a photo of each page of your discharge papers. Lay each page flat in good light so the words are easy to read.',
    REQUEST_SMS_UNNAMED:
      'Hi, this is Heather. Reply to this text with a photo of each page of your discharge papers. Lay each page flat in good light so the words are easy to read.',
    FOLLOWUP_SUMMARY: 'Thanks, I read your discharge papers. I can help with {sections}. What would you like to know?',
    FOLLOWUP_SUMMARY_NO_SECTIONS: 'Thanks, I read your discharge papers. What would you like to know?',
    FOLLOWUP_ANSWER: 'Thanks, I read your discharge papers. Your paperwork says: {items}.',
    NOT_FOUND:
      "Thanks, I read your discharge papers. I didn't see anything about {topic} on the pages you sent. Your doctor or the clinic listed on your papers can tell you.",
    RETAKE:
      "Thanks for the photo. I couldn't read all of it{reason}. Could you take another one? Lay the page flat in good light and fill the screen with the page.",
  },
  es: {
    REQUEST_SMS_NAMED:
      'Hola {firstName}, soy Heather. Responda a este mensaje con una foto de cada página de sus papeles de alta. Ponga cada página sobre una superficie plana y con buena luz para que se lean bien las palabras.',
    REQUEST_SMS_UNNAMED:
      'Hola, soy Heather. Responda a este mensaje con una foto de cada página de sus papeles de alta. Ponga cada página sobre una superficie plana y con buena luz para que se lean bien las palabras.',
    FOLLOWUP_SUMMARY: 'Gracias, ya leí sus papeles de alta. Le puedo ayudar con {sections}. ¿Qué le gustaría saber?',
    FOLLOWUP_SUMMARY_NO_SECTIONS: 'Gracias, ya leí sus papeles de alta. ¿Qué le gustaría saber?',
    FOLLOWUP_ANSWER: 'Gracias, ya leí sus papeles de alta. Sus papeles dicen: {items}.',
    NOT_FOUND:
      'Gracias, ya leí sus papeles de alta. No vi nada sobre {topic} en las páginas que me envió. Su médico o la clínica que aparece en sus papeles le puede decir.',
    RETAKE:
      'Gracias por la foto. No pude leerla toda{reason}. ¿Puede tomar otra? Ponga la página sobre una superficie plana, con buena luz, y que la página llene la pantalla.',
  },
};

/** 'es' only when the stored language starts with "es"; everything else is English. */
export function toLanguage(raw: string | null | undefined): PhotoLanguage {
  return typeof raw === 'string' && raw.trim().toLowerCase().startsWith('es') ? 'es' : 'en';
}

export function copyText(key: CopyKey, language: PhotoLanguage): string {
  return COPY[language][key];
}

/** The QR invite line itself; the caller adds ". " before it. No final period. */
export function qrInviteLine(language: PhotoLanguage): string {
  return COPY[language].QR_INVITE;
}

// ----------------------------------------------------------------------------
// REQUEST_SMS
// ----------------------------------------------------------------------------

const USABLE_FIRST_NAME = /^[\p{L}'’-]{1,30}$/u;

/** The first word of the first name, when it is 1 to 30 letters, apostrophes or hyphens. */
export function usableFirstName(firstName: string | null | undefined): string | null {
  if (typeof firstName !== 'string') return null;
  const first = firstName.trim().split(/\s+/)[0] ?? '';
  return USABLE_FIRST_NAME.test(first) ? first : null;
}

export function requestSmsText(language: PhotoLanguage, firstName: string | null | undefined): string {
  const name = usableFirstName(firstName);
  const t = TEMPLATES[language];
  return name ? t.REQUEST_SMS_NAMED.replace('{firstName}', name) : t.REQUEST_SMS_UNNAMED;
}

// ----------------------------------------------------------------------------
// FOLLOWUP_SUMMARY
// ----------------------------------------------------------------------------

const SECTION_NAMES: Record<PhotoLanguage, Record<keyof PromptSummary['counts'], string>> = {
  en: {
    medicines: 'your medicines',
    followUps: 'your follow-up visits',
    warningSigns: 'the warning signs to watch for',
    otherInstructions: 'your other instructions',
  },
  es: {
    medicines: 'sus medicinas',
    followUps: 'sus citas de seguimiento',
    warningSigns: 'las señales de alarma',
    otherInstructions: 'las demás instrucciones',
  },
};

const SECTION_ORDER: ReadonlyArray<keyof PromptSummary['counts']> = [
  'medicines',
  'followUps',
  'warningSigns',
  'otherInstructions',
];

/** "a", "a and b", "a, b and c" (Spanish "y"). */
export function joinList(items: string[], language: PhotoLanguage): string {
  const and = language === 'es' ? ' y ' : ' and ';
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')}${and}${items[items.length - 1]}`;
}

export function followupSummaryText(language: PhotoLanguage, counts: PromptSummary['counts']): string {
  const names = SECTION_ORDER.filter((key) => (counts[key] ?? 0) > 0).map((key) => SECTION_NAMES[language][key]);
  const t = TEMPLATES[language];
  if (names.length === 0) return t.FOLLOWUP_SUMMARY_NO_SECTIONS;
  return t.FOLLOWUP_SUMMARY.replace('{sections}', joinList(names, language));
}

// ----------------------------------------------------------------------------
// FOLLOWUP_ANSWER
// ----------------------------------------------------------------------------

/** Added after a medication item (with a space); `unknown` adds nothing. */
export const DIRECTIVE_SUFFIX: Record<PhotoLanguage, Record<MedDirective, string>> = {
  en: { start: '(new)', continue: '(keep taking)', change: '(changed)', stop: '(stop taking)', unknown: '' },
  es: { start: '(nuevo)', continue: '(seguir tomando)', change: '(cambió)', stop: '(dejar de tomar)', unknown: '' },
};

function answerItem(fact: PhotoFact, language: PhotoLanguage): string {
  if (fact.section !== 'medication' || !fact.directive) return fact.text;
  const suffix = DIRECTIVE_SUFFIX[language][fact.directive] ?? '';
  return suffix ? `${fact.text} ${suffix}` : fact.text;
}

function renderAnswer(language: PhotoLanguage, items: string[], withMore: boolean): string {
  const joined = items.join('; ');
  // A fact that already ends a sentence keeps its own punctuation (copied
  // word for word); the template's final period is not doubled.
  const body = /[.!?]$/.test(joined)
    ? TEMPLATES[language].FOLLOWUP_ANSWER.replace('{items}.', joined)
    : TEMPLATES[language].FOLLOWUP_ANSWER.replace('{items}', joined);
  return withMore ? `${body} ${COPY[language].FOLLOWUP_ANSWER_MORE}` : body;
}

/**
 * FOLLOWUP_ANSWER from the usable facts already matched to the topic, in page
 * order. Each fact text is copied exactly (so it still matches the guardrails'
 * verifiedQuotes); a fact over FOLLOWUP_ITEM_MAX_CHARS is skipped, never cut.
 * At most FOLLOWUP_MAX_ITEMS items, stopping before the item that would push
 * the whole text (with FOLLOWUP_ANSWER_MORE) over FOLLOWUP_MAX_CHARS.
 * FOLLOWUP_ANSWER_MORE is added when any matching fact was left out.
 * null when no item fits: the caller sends FOLLOWUP_CANT_TEXT.
 */
export function followupAnswerText(
  language: PhotoLanguage,
  facts: PhotoFact[]
): { text: string; included: PhotoFact[]; leftOut: number } | null {
  const included: PhotoFact[] = [];
  const items: string[] = [];
  let skippedAny = false;

  for (let index = 0; index < facts.length; index += 1) {
    const fact = facts[index];
    if (typeof fact?.text !== 'string' || fact.text.trim().length === 0 || fact.text.length > FOLLOWUP_ITEM_MAX_CHARS) {
      skippedAny = true;
      continue;
    }
    if (items.length >= FOLLOWUP_MAX_ITEMS) break;
    const candidate = [...items, answerItem(fact, language)];
    const isLast = index === facts.length - 1;
    const fitsWithMore = renderAnswer(language, candidate, true).length <= FOLLOWUP_MAX_CHARS;
    const fitsAsLast = isLast && !skippedAny && renderAnswer(language, candidate, false).length <= FOLLOWUP_MAX_CHARS;
    if (!fitsWithMore && !fitsAsLast) break;
    items.push(candidate[candidate.length - 1]);
    included.push(fact);
  }

  if (included.length === 0) return null;
  const leftOut = facts.length - included.length;
  return { text: renderAnswer(language, items, leftOut > 0), included, leftOut };
}

// ----------------------------------------------------------------------------
// NOT_FOUND
// ----------------------------------------------------------------------------

const TOPIC_LABELS: Record<PhotoLanguage, Record<PhotoTopic, string>> = {
  en: {
    medications: 'your medicines',
    follow_up: 'a follow-up visit',
    warning_signs: 'warning signs',
    activity: 'activity',
    diet: 'diet',
    wound_care: 'wound care',
    other: 'that',
  },
  es: {
    medications: 'sus medicinas',
    follow_up: 'una cita de seguimiento',
    warning_signs: 'señales de alarma',
    activity: 'la actividad física',
    diet: 'la dieta',
    wound_care: 'el cuidado de la herida',
    other: 'eso',
  },
};

export function topicLabel(language: PhotoLanguage, topic: PhotoTopic): string {
  return TOPIC_LABELS[language][topic] ?? TOPIC_LABELS[language].other;
}

export function notFoundText(language: PhotoLanguage, topic: PhotoTopic): string {
  return TEMPLATES[language].NOT_FOUND.replace('{topic}', topicLabel(language, topic));
}

// ----------------------------------------------------------------------------
// RETAKE
// ----------------------------------------------------------------------------

/** The issues that name a reason, in the order the first one found is used. */
export const RETAKE_ISSUE_ORDER: readonly PageIssue[] = ['cut_off', 'blurry', 'glare', 'too_dark', 'too_far'];

const RETAKE_REASONS: Record<PhotoLanguage, Partial<Record<PageIssue, string>>> = {
  en: {
    cut_off: ' because part of the page is cut off',
    blurry: " because it's a little blurry",
    glare: ' because of a glare on the paper',
    too_dark: " because it's a little dark",
    too_far: ' because the page is small in the photo',
  },
  es: {
    cut_off: ' porque se cortó una parte de la página',
    blurry: ' porque está un poco borrosa',
    glare: ' por un reflejo en el papel',
    too_dark: ' porque está un poco oscura',
    too_far: ' porque la página se ve pequeña en la foto',
  },
};

/** The first of RETAKE_ISSUE_ORDER present in `issues`, else null. */
export function pickRetakeIssue(issues: readonly PageIssue[] | null | undefined): PageIssue | null {
  if (!issues || issues.length === 0) return null;
  return RETAKE_ISSUE_ORDER.find((issue) => issues.includes(issue)) ?? null;
}

export function retakeText(language: PhotoLanguage, issues: PageIssue[]): string {
  const issue = pickRetakeIssue(issues);
  const reason = issue ? RETAKE_REASONS[language][issue] ?? '' : '';
  return TEMPLATES[language].RETAKE.replace('{reason}', reason);
}
