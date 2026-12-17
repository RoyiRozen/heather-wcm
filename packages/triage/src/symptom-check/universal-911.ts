/**
 * The universal 911 signs (R1 WSE-F1, final clinical safety review): signs
 * that are an emergency whatever else the patient says, so a chest pain
 * mention that comes with one ("chest pain and my face is drooping", "chest
 * pain and I took too many pills", "my lips are blue", "my oxygen is 85") is
 * RED at once and the model's own emergency escalation is never held back by
 * the server guard.
 *
 * The list is WS-B's where-to-go `universal911` (clinical/ed_where_to_go.v1.json:
 * breathing, airway, blue lips, confusion, fainting, bleeding, stroke), read
 * with WS-B's own negation-aware matcher, plus three rows WS-B's table does
 * not carry: self-harm, an overdose, and an oxygen reading under 90. On a lane
 * where breathing is a checked family (the non-ED lanes) the breathing row is
 * left to the breathing check, which has its own STEP 0 floor. Hypothetical,
 * recited and someone else's clauses never count. Missing a sign here only
 * means the check asks its danger screen; a match can only add a RED.
 * New clinical content, pending Brock and Nadine (docs/symptom-check/OWED.md).
 */
import { loadWhereToGoConfig } from '../where-to-go/config';
import { anyKeyMatches, foldSymptom } from '../where-to-go/match';

/** Self-harm in their own words (affirmed: "I don't want to hurt myself" does not count). */
export const SELF_HARM_KEYS: readonly string[] = [
  'kill myself',
  'killing myself',
  'suicide',
  'suicidal',
  'end my life',
  'take my life',
  'hurt myself',
  'harm myself',
  'self harm',
  'want to die',
  'better off dead',
  'quitarme la vida',
  'suicidarme',
  'matarme',
];

/** An overdose in their own words. */
export const OVERDOSE_KEYS: readonly string[] = [
  'overdose',
  'overdosed',
  'took too many',
  'took too much',
  'swallowed too many',
  'whole bottle',
  'sobredosis',
];

/** An oxygen reading ("my oxygen is 85", "O2 sat 86%", "pulse ox says 88"). */
const OXYGEN_READING = /\b(?:o2|oxygen|spo2|sats?|saturation|pulse\s*ox(?:imeter)?)\b[^0-9\n.;!?]{0,25}?\b([1-9][0-9])\s*(?:%|percent)?/i;
const OXYGEN_FLOOR = 90;

/** A clause that only imagines it ("if my face droops I'll call", "in case I pass out"). */
const HYPOTHETICAL = /\b(?:if|in case|whenever|unless)\b/i;

/** Words that look like a sign and are not ("confused about my meds", "a faint ache"): removed before that sign is read. */
const NOT_THE_SIGN: Record<string, RegExp> = {
  u911_confusion: /\bconfus(?:ed|ion)\s+(?:about|over|with|by|on)\b[^,]*/gi,
  u911_fainting: /\bfaint\s+(?:ache|aching|pain|twinge|discomfort|pressure|tightness|soreness|smell|sound|line|rash|mark|bruise)\b/gi,
};

export interface UniversalSign {
  id: string;
}

/** The why line of a universal sign's RED (new wording, pending Brock and Nadine). */
export const UNIVERSAL_911_WHY = {
  en: 'That can be a sign of an emergency, and it needs emergency care right away.',
  es: 'Eso puede ser una señal de una emergencia, y necesita atención de emergencia de inmediato.',
};

/**
 * Nov 25, 2026 (triage cases TC106, TC013; docs/triage-decision/PLAN.md "2
 * benign cases are sent to 911 by the floor"). Two things the list used to
 * read as an emergency happening to the patient now:
 *
 * - Someone else's history: "My husband had a stroke last year, his face
 *   drooped and he couldn't talk, so I know the signs." A part of a clause
 *   about another person (a family word after "my", or he/she/they) with no
 *   word about the patient (I, me, my) is left out. "My wife says my face is
 *   drooping" still counts: it is about the patient.
 * - Their own usual breathing: "a little short of breath, I have asthma, it's
 *   about like usual for me". Breathing they call usual for them, with no
 *   severe or new-or-worse word anywhere in the text, is left to the decision
 *   (which asks) instead of the instant 911 line. "I can't breathe", gasping,
 *   few words, worse or new always count.
 */
const MY_OTHER_PERSON =
  /\bmy\s+(?:husband|wife|partner|spouse|mom|mother|dad|father|son|daughter|brother|sister|friend|neighbor|neighbour|grandma|grandmother|grandpa|grandfather|aunt|uncle|cousin|kids?|child|baby|boyfriend|girlfriend|roommate|coworker)\b/gi;
const OTHER_PERSON = new RegExp(`${MY_OTHER_PERSON.source}|\\b(?:he|she|his|him|they|them|their|he's|she's|they're)\\b`, 'i');
const FIRST_PERSON = /\b(?:i|i'm|im|i've|ive|i'd|me|my|myself|mine)\b/i;
const CLAUSE_PARTS = /,|\band\b|\bso\b/i;

function aboutSomeoneElse(part: string): boolean {
  return OTHER_PERSON.test(part) && !FIRST_PERSON.test(part.replace(MY_OTHER_PERSON, ' '));
}

/** The clause without its parts about another person (unchanged when none is). */
function patientsOwnWords(clause: string): string {
  if (!OTHER_PERSON.test(clause)) return clause;
  return clause
    .split(CLAUSE_PARTS)
    .filter((part) => !aboutSomeoneElse(part))
    .join(', ')
    .trim();
}

const USUAL_FOR_ME =
  /\b(?:like|as)\s+(?:usual|normal|always)\b|\b(?:usual|normal)\s+for\s+me\b|\bmy\s+(?:usual|normal|baseline)\b|\bsame\s+as\s+(?:always|usual|every\s*day)\b|\balways\s+like\s+(?:this|that)\b/i;

/**
 * Nov 26, 2026 (Royi's Day 2 test call: "my breathing is a bit heavy, but I
 * think it's related to stress" got the instant 911 line and an emergency
 * alert). One rule instead of a patch per sign: a sign whose seriousness
 * depends on how bad it is (breathing, feeling faint, chest heaviness), said
 * mildly or with a hedge ("a bit", "slightly", "mild", "I think it's stress"),
 * or called usual for them, is left to the decision, which asks first and can
 * still send them to 911. Signs that are an emergency however they are said
 * (stroke, swelling, blue skin, confusion, heavy bleeding, self-harm, an
 * overdose, a low oxygen reading) are never softened, and a strong or
 * changed word anywhere in the text ("can't breathe", gasping, crushing,
 * fainted, worse, new, sudden) always keeps the sign.
 */
export const SOFTENABLE_911_SIGNS: ReadonlySet<string> = new Set(['u911_breathing', 'u911_fainting', 'u911_chest_crushing']);

const MILD_OR_HEDGED =
  /\b(?:a\s+(?:bit|little|tad|touch)(?!\s+(?:while|later|earlier|ago|before|after|bit\s+ago))|slight(?:ly)?|mild(?:ly)?|kind\s+of|kinda|sort\s+of|somewhat|not\s+(?:too|that|very)\s+bad|not\s+bad|a\s+little\s+bit|probably\s+(?:just|from|stress|anxiety|nerves)|i\s+think\s+(?:it'?s|its|it\s+is)|maybe\s+(?:it'?s|its|from|related|because)|(?:related|due)\s+to\s+(?:stress|anxiety|nerves)|from\s+(?:stress|anxiety|nerves)|(?:just|only)\s+(?:stress|anxiety|nerves|anxious|nervous))\b/i;

const STRONG_OR_CHANGED =
  /\b(?:can'?t|cannot|can\s+not|couldn'?t|unable\s+to)\s+(?:breathe|breath|catch|speak|talk|finish|get|stand|wake)\b|\bgasp|\bstruggl|\bbarely\b|\bfew\s+words\b|\bworse\b|\bworsening\b|\bnew\b|\bnever\s+(?:had|been|like)\b|\bcrush|\belephant\b|\bfainted\b|\bpass(?:ed)?\s+out\b|\bblack(?:ed)?\s+out\b|\bunconscious\b|\bsudden(?:ly)?\b|\bsevere\b|\bworst\b|\bterrible\b|\bawful\b/i;

/** Words that name some other symptom or body part: a hedge on one of those is about it, not the sign. */
const OTHER_SYMPTOM =
  /\b(?:pain|ache|aching|hurt|hurts|hurting|sore|tired|fatigue|nause\w*|vomit\w*|throw(?:ing)?\s+up|fever|chills?|cough\w*|headache|dizz\w*|swell\w*|swollen|rash|itch\w*|bleed\w*|diarrh\w*|constipat\w*|cramp\w*|belly|stomach|abdom\w*|back|legs?|arms?|head|throat|numb\w*|tingl\w*|weak\w*)\b/i;

/**
 * Is the sign said mildly? Every part of the clause that names it is mild or
 * hedged; or another part carries a hedge that is about no other symptom
 * ("very short breathing, a bit heavy, maybe related to stress": the hedges
 * describe the breathing); or the text calls it usual for them. A hedge on a
 * different symptom never softens the sign (TC002: "a little chest pain, and
 * I'm short of breath" keeps the breathing).
 */
function saidMildly(clause: string, keys: readonly string[], usualForMe: boolean): boolean {
  if (usualForMe) return true;
  const parts = clause
    .split(/,|\band\b|;/i)
    .map((part) => part.trim())
    .filter(Boolean);
  const naming = parts.filter((part) => anyKeyMatches(keys, foldSymptom(part)));
  if (naming.length === 0) return false;
  if (naming.every((part) => MILD_OR_HEDGED.test(part))) return true;
  return parts.some((part) => !naming.includes(part) && MILD_OR_HEDGED.test(part) && !OTHER_SYMPTOM.test(part));
}

function clauses(text: string): string[] {
  return text
    .split(/[\n.!?;]+|\bbut\b/gi)
    .map((c) => c.trim())
    .filter(Boolean);
}

/**
 * Nov 26, 2026 (Purnjay: "Heather should be following Brock's knowledge
 * bank"). Brock's bank makes breathlessness RED for a chest pain patient only
 * when it is sudden, or comes with chest pain, sweating, arm or jaw pain,
 * nausea or a sense of doom; gradual breathlessness is YELLOW. For the triage
 * decision's floor (brockFloorNet) plain breathlessness on its own ("I'm short
 * of breath", "my breathing has been kinda short") is therefore not an instant
 * 911: the decision asks first. Difficulty breathing words (can't breathe,
 * gasping, few words, trouble breathing) and breathlessness with those
 * companions stay instant. Every other caller keeps the list as it was.
 */
const PLAIN_BREATHLESS =
  /\b(?:short(?:ness)?\s+of\s+breath|short\s+(?:of\s+)?breath(?:ing)?|breathless(?:ness)?|winded|out\s+of\s+breath|breathing\s+(?:has\s+been\s+|is\s+|feels\s+)?(?:kind\s+of\s+|kinda\s+|a\s+bit\s+|a\s+little\s+)?(?:short|heavy|heavier|off)|breath(?:ing)?\s+(?:is\s+|has\s+been\s+)?(?:a\s+bit\s+|kinda\s+)?(?:short|heavy))\b/i;
const DIFFICULTY_BREATHING =
  /\b(?:can'?t|cannot|can\s+not|couldn'?t|unable\s+to)\s+(?:breathe|catch|get\s+(?:enough\s+)?air|speak|talk|finish|complete)\b|\bgasp|\bstruggl|\bbarely\s+breath|\bfew\s+words\b|\btrouble\s+breathing\b|\bdifficulty\s+breathing\b|\bhard\s+to\s+breathe\b|\bchok(?:e|ing)\b/i;
const BREATHLESS_COMPANIONS =
  /\bchest\b|\bsweat(?:y|ing)?\b|\bclammy\b|\barms?\b|\bjaw\b|\bneck\b|\bshoulder\b|\bnause(?:a|ous)\b|\bvomit|\bthrowing\s+up\b|\bdoom\b|\bsudden(?:ly)?\b|\bcoughing\s+up\s+blood\b|\bfaint|\bpass(?:ed)?\s+out\b/i;

function plainBreathlessOnly(clause: string, text: string): boolean {
  return PLAIN_BREATHLESS.test(clause) && !DIFFICULTY_BREATHING.test(clause) && !BREATHLESS_COMPANIONS.test(text);
}

/** The first universal 911 sign affirmed in these words, or null. */
export function universal911Sign(
  text: string,
  options: {
    breathingChecked?: boolean;
    /** The triage decision's floor only: plain breathlessness on its own asks first (Brock's bank). */
    breathlessNeedsMore?: boolean;
  } = {}
): UniversalSign | null {
  const config = loadWhereToGoConfig();
  // A strong or changed word anywhere keeps every sign. "Usual for me" may be
  // its own sentence (the asthma case); a mild or hedging word must sit in the
  // same part of the sentence as the sign it softens (TC002: "a little chest
  // pain, and I'm short of breath" keeps the breathing).
  const strong = STRONG_OR_CHANGED.test(text);
  const usualForMe = USUAL_FOR_ME.test(text);
  for (const whole of clauses(text)) {
    if (HYPOTHETICAL.test(whole)) continue;
    const clause = patientsOwnWords(whole);
    if (!clause) continue;
    const folded = foldSymptom(clause);
    for (const sign of config?.universal911 ?? []) {
      if (options.breathingChecked && sign.id === 'u911_breathing') continue;
      const notSign = NOT_THE_SIGN[sign.id];
      if (!anyKeyMatches(sign.keys, notSign ? foldSymptom(clause.replace(notSign, ' ')) : folded)) continue;
      if (!strong && SOFTENABLE_911_SIGNS.has(sign.id) && saidMildly(clause, sign.keys, usualForMe)) continue;
      if (options.breathlessNeedsMore && sign.id === 'u911_breathing' && plainBreathlessOnly(clause, text)) continue;
      return { id: sign.id };
    }
    if (anyKeyMatches(SELF_HARM_KEYS, folded)) return { id: 'u911_self_harm' };
    if (anyKeyMatches(OVERDOSE_KEYS, folded)) return { id: 'u911_overdose' };
    const o2 = OXYGEN_READING.exec(clause);
    if (o2 && Number(o2[1]) < OXYGEN_FLOOR && !/\b(?:not|never|no)\b/i.test(clause.slice(0, o2.index ?? 0))) return { id: 'u911_oxygen' };
  }
  return null;
}
