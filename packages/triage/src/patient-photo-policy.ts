/**
 * What to do when a patient texts Heather a photo (FEATURE_PATIENT_PHOTOS, off).
 *
 * From the 2026-09-21 call, two distinct uses arrived together and must NOT be
 * handled the same way:
 *
 *   "What do you have on your discharge note? Oh, can you take a picture of
 *    this?"  -> reading a DOCUMENT. Safe, and it is how Heather gets context
 *    when there is no EHR feed.
 *
 *   "people always take a picture of their stitches and, like, is this normal?
 *    Is that normal?"  -> a clinical judgement about a body part. Heather does
 *    NOT make that judgement. The photo goes to a human.
 *
 * THE CENTRAL RULE: `kind` is decided from what the PATIENT SAID, never from
 * inspecting the image. Classifying an image in order to decide whether it is
 * safe to look at that image is circular — the model would already have looked.
 * When we cannot tell from their words, we ASK. We never guess.
 *
 * Brock's cellulitis example is why an image is not a verdict:
 *   "you have a rash on your arm. We'll draw a circle around it... if it starts
 *    to spread beyond this... HOW MUCH IS IT SPREADING is what matters."
 * The clinically meaningful signal is change against a prior reference, not a
 * single frame. A one-shot look at one photo cannot produce it, which is a
 * second reason not to let Heather pronounce on wound photos at all.
 *
 * Pure: no DB, no network, no model. Decisions in, decisions out.
 */

export type PatientPhotoKind =
  | 'unclassified'
  | 'discharge_document'
  | 'wound_or_site'
  | 'other'
  | 'declined';

/** What happens to this photo. Exactly one of these, always. */
export type PatientPhotoAction =
  /** Read it with the document OCR path and use the text as context. */
  | { kind: 'extract_document'; reason: string }
  /** Store, acknowledge, put in front of a human. Never interpreted. */
  | { kind: 'route_to_care_team'; reason: string; patientMessage: string }
  /** We do not know what it is; ask the patient before doing anything. */
  | { kind: 'ask_what_it_is'; reason: string; patientMessage: string }
  /** Nothing usable (unsupported type, too large, fetch failed). */
  | { kind: 'unusable'; reason: string; patientMessage: string };

/** Image types the document OCR path actually accepts. */
export const SUPPORTED_PHOTO_CONTENT_TYPES = [
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/heic',
  'image/heif',
  'image/webp',
] as const;

/**
 * Twilio caps inbound MMS media at 5 MB, and the existing upload path caps at
 * 8 MB. Staying under the lower of the two keeps behavior predictable.
 */
export const MAX_PHOTO_BYTES = 5 * 1024 * 1024;

export function isSupportedPhotoContentType(contentType: string | null | undefined): boolean {
  if (!contentType) return false;
  const normalized = contentType.split(';')[0].trim().toLowerCase();
  return (SUPPORTED_PHOTO_CONTENT_TYPES as readonly string[]).includes(normalized);
}

/**
 * Words that tell us the photo is of the patient's BODY.
 *
 * Deliberately broad, and deliberately the first thing checked: a false
 * positive here routes a discharge photo to a human, which costs a little care
 * time. A false negative sends a picture of someone's wound into a document
 * OCR call. Those costs are not symmetric.
 */
const BODY_PHOTO_PATTERNS: RegExp[] = [
  /\b(?:wound|cut|incision|laceration|stitch(?:es)?|suture[sd]?|staple[sd]?)\b/i,
  /\b(?:rash|redness|red|swollen|swelling|bruise|blister|boil|abscess|ulcer|sore)\b/i,
  /\b(?:infected|infection|pus|oozing|draining|drainage|bleeding|scab)\b/i,
  /\b(?:my (?:arm|leg|foot|hand|back|stomach|belly|chest|skin|toe|finger|ankle|knee))\b/i,
  /\b(?:does (?:this|it) look|is (?:this|it) (?:normal|ok|okay|infected|getting worse)|what do you think of (?:this|it)|should i be worried)\b/i,
  /\b(?:spreading|spread past|getting bigger|worse than yesterday|beyond the (?:circle|line|mark))\b/i,
];

/** Words that tell us it is paperwork. */
const DOCUMENT_PHOTO_PATTERNS: RegExp[] = [
  /\b(?:discharge|paperwork|instructions|after[- ]?visit|avs|summary|the paper|papers|printout|print[- ]?out)\b/i,
  /\b(?:prescription|rx|script|pill bottle|medication list|med list|label)\b/i,
  /\b(?:appointment|referral|slip|card|form|letter)\b/i,
  /\b(?:you asked for|here(?:'s| is) (?:the|my)|sending (?:the|my)|this is (?:the|my))\b.{0,30}\b(?:paper|note|instruction|summary|sheet)\b/i,
];

/**
 * Spanish captions (FEATURE_DISCHARGE_PHOTOS, plan 3.7.12). Matched on caption
 * text that is lowercased, accent-stripped and punctuation-stripped, so
 * "la herida está roja" and "LA HERIDA ESTA ROJA!" read the same. Body words
 * in either language are checked before document words in either language.
 */
const SPANISH_BODY_PHOTO_PATTERNS: RegExp[] = [
  /\b(?:herida|corte|puntos|grapas|incision|sarpullido|roja|rojo|hinchada|hinchado|moreton|ampolla|pus|supura|sangra|infectada)\b/,
  /\b(?:es normal|se ve bien|mi brazo|mi pierna|mi pie|mi piel)\b/,
];

const SPANISH_DOCUMENT_PHOTO_PATTERNS: RegExp[] = [
  /\b(?:alta|papeles|instrucciones|resumen|receta|lista de medicinas|cita|hoja)\b/,
];

/** Lowercase, strip accents (NFKD), turn punctuation into spaces, collapse spaces. */
function normalizeCaptionForSpanish(caption: string): string {
  return caption
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Decide what a photo is, from the patient's own words plus any context we
 * already had.
 *
 * `expectingDocument` is set when Heather just asked for the discharge
 * paperwork. It resolves an otherwise-ambiguous photo, because we asked for a
 * document and they answered — but it NEVER overrides body-photo language. A
 * patient who was asked for their paperwork and instead sends "does this look
 * infected?" gets the safe path.
 */
export function classifyPhotoFromPatientWords(input: {
  caption?: string | null;
  /** Heather asked for the discharge document on the immediately prior turn. */
  expectingDocument?: boolean;
}): PatientPhotoKind {
  const caption = (input.caption ?? '').trim();

  // Body language wins over everything, including an outstanding request for a
  // document. Asymmetric costs (see BODY_PHOTO_PATTERNS).
  // Order: English body, Spanish body, English document, Spanish document.
  const spanish = caption ? normalizeCaptionForSpanish(caption) : '';
  if (caption && BODY_PHOTO_PATTERNS.some((re) => re.test(caption))) return 'wound_or_site';
  if (spanish && SPANISH_BODY_PHOTO_PATTERNS.some((re) => re.test(spanish))) return 'wound_or_site';
  if (caption && DOCUMENT_PHOTO_PATTERNS.some((re) => re.test(caption))) return 'discharge_document';
  if (spanish && SPANISH_DOCUMENT_PHOTO_PATTERNS.some((re) => re.test(spanish))) return 'discharge_document';
  if (input.expectingDocument) return 'discharge_document';
  return 'unclassified';
}

/**
 * The one decision function. Ordering is the safety property:
 *
 *   1. unusable   — nothing to do with it
 *   2. body photo — route to a human, never read
 *   3. document   — extract
 *   4. anything else — ASK; never assume
 */
export function decidePhotoAction(input: {
  contentType: string | null | undefined;
  sizeBytes?: number | null;
  caption?: string | null;
  expectingDocument?: boolean;
  language?: 'en' | 'es';
}): PatientPhotoAction {
  const es = input.language === 'es';

  if (!isSupportedPhotoContentType(input.contentType)) {
    return {
      kind: 'unusable',
      reason: `Unsupported media type: ${input.contentType ?? 'none'}.`,
      patientMessage: es
        ? 'No pude abrir ese archivo. ¿Puede enviarme una foto (JPG o PNG)?'
        : "I couldn't open that file. Could you send it as a photo (JPG or PNG)?",
    };
  }

  if (input.sizeBytes != null && input.sizeBytes > MAX_PHOTO_BYTES) {
    return {
      kind: 'unusable',
      reason: `Photo is ${input.sizeBytes} bytes, over the ${MAX_PHOTO_BYTES} limit.`,
      patientMessage: es
        ? 'Esa foto es demasiado grande para abrirla. ¿Puede enviar una más pequeña?'
        : "That photo is too large for me to open. Could you send a smaller one?",
    };
  }

  const kind = classifyPhotoFromPatientWords(input);

  if (kind === 'wound_or_site') {
    return {
      kind: 'route_to_care_team',
      reason: 'The patient described a photo of their body; Heather does not assess images.',
      // Says what will happen, promises no timeline, and gives no read on the
      // photo -- not even a reassuring one, because "that looks fine" from
      // someone who cannot see it is the failure mode this whole path exists
      // to prevent.
      patientMessage: es
        ? 'Gracias por enviarla. Yo no puedo evaluar fotos, así que se la paso a una persona de su equipo de atención para que la revise. Si algo empeora —más dolor, fiebre, o si se extiende— no espere: llame a su equipo de atención o al 911.'
        : "Thanks for sending that. I'm not able to assess photos myself, so I'm passing it to someone on your care team to look at. If anything gets worse in the meantime — more pain, a fever, or it spreading — please don't wait for me: call your care team, or 911 if it's urgent.",
    };
  }

  if (kind === 'discharge_document') {
    return {
      kind: 'extract_document',
      reason: 'The patient sent paperwork; read it with the document OCR path.',
    };
  }

  return {
    kind: 'ask_what_it_is',
    reason: 'Nothing in the message says what the photo shows; ask rather than guess.',
    patientMessage: es
      ? 'Recibí su foto, gracias. ¿Me dice qué muestra? ¿Son sus instrucciones de alta, o es una foto de cómo se ve algo en su cuerpo?'
      : "I got your photo, thank you. Can you tell me what it shows — is it your discharge paperwork, or a photo of how something looks on your body?",
  };
}

/**
 * The line Heather may say about a wound photo once it is with the care team.
 *
 * Exported so the prompt and the tests read the SAME string: a paraphrase
 * generated at runtime is exactly where "it looks like it's healing well"
 * would creep in.
 */
export function woundPhotoAcknowledgement(language: 'en' | 'es' = 'en'): string {
  const action = decidePhotoAction({
    contentType: 'image/jpeg',
    caption: 'my stitches',
    language,
  });
  // Structurally always the route_to_care_team branch; narrowed rather than
  // asserted so a future edit that changes the routing cannot silently ship an
  // empty acknowledgement.
  return action.kind === 'route_to_care_team' ? action.patientMessage : '';
}
