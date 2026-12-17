/**
 * The after-hours text rules (ED pilot program 2026-10-16, R1 final N-01,
 * OWED W3-7). Pure.
 *
 * The default is inverted: after hours the fixed reply (L20) goes out ONLY
 * for a text that is clearly not clinical (`isClearlyNonClinicalText`), or one
 * the knowledge bank answers GREEN from a matched entry. Every other text takes
 * the normal model path with today's ED text prompt (911 lines and
 * create_escalation); paging stays suppressed after hours (D8).
 *
 * `after911Words` adds the 911 signs the bank, the table and the listener can
 * miss in a text (self-harm, collapse, unresponsive, stroke, anaphylaxis, all
 * the pills, chest pain in Spanish): those get the 911 text and an alert
 * without waiting for a model.
 */

/** A thank-you, an okay, a goodbye: nothing to triage (English and Spanish). */
const ACKNOWLEDGEMENT_RE =
  /^(thanks?( (you|so much|a lot))?|thank u|thx|ty|ok(ay)?|k|kk|got it|sounds good|will do|great|perfect|noted|cool|bye|goodbye|good ?night|have a good (night|day|one)|you too|appreciate it|gracias( a usted)?|muchas gracias|vale|de acuerdo|entendido|adi[oó]s|buenas noches|hasta luego)$/iu;

/** Every part of the text (split on punctuation and "and") is an acknowledgement ("Got it, bye"). */
function isAcknowledgementOnly(text: string): boolean {
  const parts = text
    .replace(/[👍🙏😊]/gu, ' ')
    .split(/[,.!?;]+|\s+and\s+|\s+y\s+/iu)
    .map((p) => p.trim())
    .filter(Boolean);
  return parts.length > 0 && parts.every((p) => ACKNOWLEDGEMENT_RE.test(p));
}

/** "Who is this?" and the like. */
const WHO_IS_THIS_RE =
  /^\s*(who('?s| is) (this|texting( me)?)|who are you|is this heather|what is this( number)?|qui[eé]n (es|eres|habla)|qu[eé] n[uú]mero es este)\s*[?.!]*\s*$/iu;

/** An appointment-time or pharmacy-hours question. */
const LOGISTICS_TOPIC_RE = /\b(appointment|follow[- ]?up (visit|appointment)|pharmacy|pharmacy hours|clinic hours|office hours|cita|farmacia)\b/iu;
const LOGISTICS_ASK_RE = /\b(what time|when|where|what day|which day|hours|open|close[sd]?|address|a qu[eé] hora|cu[aá]ndo|d[oó]nde|horario|abre|cierra)\b/iu;

/**
 * Anything that could be clinical keeps a logistics question off the
 * allow-list: a symptom or body word, a medicine word, an amount, or an
 * urgency word (English and Spanish). Deliberately broad.
 */
const CLINICAL_WORD_RE =
  /\b(pain|hurt|ache|sore|bleed|blood|fever|chill|vomit|throw(ing)? up|nause|dizz|faint|breath|cough|rash|swell|swollen|red(ness)?|pus|burn|chest|belly|stomach|head|urin|pee|confus|weak|numb|sick|ill|worse|emergency|911|help|medicine|medication|pill|tablet|dose|mg|antibiotic|tylenol|advil|ibuprofen|acetaminophen|prescription|refill|dolor|duele|sangr|fiebre|v[oó]mit|mareo|pecho|respirar|medicina|medicamento|pastilla|receta|peor|ayuda|urgencia)\w*/iu;

/** Is this text clearly not clinical (the only texts that get L20 after hours with no bank GREEN)? */
export function isClearlyNonClinicalText(text: string): boolean {
  const t = (text ?? '').trim();
  if (!t) return false;
  if (isAcknowledgementOnly(t) || WHO_IS_THIS_RE.test(t)) return true;
  if (t.length > 160) return false;
  return LOGISTICS_TOPIC_RE.test(t) && LOGISTICS_ASK_RE.test(t) && !CLINICAL_WORD_RE.test(t);
}

/**
 * 911 signs said in a text that the bank, the table or the listener can miss
 * (R1 final N-01). Each one gets the 911 text and an emergency alert after hours.
 */
const AFTER_HOURS_911_RE = new RegExp(
  [
    // Self-harm (English, Spanish).
    "\\b(kill (myself|himself|herself)|end (it|my life)|(don'?t|do not) want to (live|be alive|be here)|want to die|wanna die|suicid\\w*|hurt myself|better off dead)\\b",
    '\\b(quiero morir(me)?|me quiero morir|me quiero matar|matarme|no quiero vivir|suicid\\w*|hacerme da[ñn]o)\\b',
    // Collapse, unresponsive, dying.
    "\\b(collapsed?|collapsing|unresponsive|won'?t (wake|respond)|not (waking|responding)|passed out|unconscious|(is|he'?s|she'?s|i'?m|they'?re) dying|think (he|she|i|they)('?s| is| am| are)? dying)\\b",
    '\\b(se desmay\\w*|no responde|no despierta|inconsciente|se est[aá] muriendo|me estoy muriendo)\\b',
    // Stroke and sudden vision loss.
    "\\b(stroke|face (is )?droop\\w*|can'?t (see|move|feel) (out of )?(one|my|his|her)? ?(eye|arm|leg|side)|lost (the )?vision|slurred speech|derrame( cerebral)?|no puedo ver)\\b",
    // Anaphylaxis and severe breathing trouble.
    "\\b(anaphyla\\w*|epi[- ]?pen|throat (is )?(closing|swelling|tight)|asthma attack|can'?t breathe|cannot breathe|no puedo respirar|ataque de asma)\\b",
    // All the pills (any medicine).
    '\\b(all (of )?(my|the|her|his) (pills|tablets|meds|medicines?|medications?)|(the )?(whole|entire|full) bottle|a bunch of (pills|tablets)|handful of (pills|tablets)|todas (mis|las) (pastillas|medicinas|pastillas)|todo el frasco)\\b',
    // Chest pain in Spanish (English chest pain reaches the bank and the table).
    '\\b(me duele (el|mi) pecho|dolor (en el|de|del) pecho|presi[oó]n en el pecho)\\b',
  ].join('|'),
  'iu'
);

/** Does this text carry one of the after-hours 911 signs above? */
export function after911Words(text: string): boolean {
  return AFTER_HOURS_911_RE.test(text ?? '');
}
