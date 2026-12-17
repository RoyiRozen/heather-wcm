/**
 * Fluid quantification (CTP #3 Block 2.1, 2026-08-25).
 *
 * Jeanette, Aug 21: "When someone gives you a unit of measurement, like a cup,
 * is that 8 ounces, 16 ounces, 32 ounces? Two cups of coffee... that's four
 * cups right there." On that call Heather answered "You're under your fluid
 * target so far today" — off an unquantified answer. Kay's call had the same
 * shape: "I drank quite a bit today", noted as "heavier drinking" and moved
 * past. Royi: "She didn't say what's a lot."
 *
 * The question IS the feature. This module turns a spoken answer into a
 * number, or says honestly that it could not.
 *
 * Pure functions, no DB and no model: the tool path and the tests share them.
 */

export const ML_PER_OUNCE = 29.5735;
export const OUNCES_PER_CUP = 8;

export const FLUID_CONTAINERS = [
  'cup',
  'mug',
  'glass',
  'bottle',
  'can',
  'bowl',
  'other',
] as const;
export type FluidContainer = (typeof FLUID_CONTAINERS)[number];

/**
 * How sure are we of the number?
 *  - stated:    the patient gave a size ("a 16-ounce mug", "a soda can")
 *  - estimated: we applied a size anchor after asking, or hit the question cap
 *  - unknown:   no number at all ("a lot") — NEVER compare this to a target
 */
export type FluidConfidence = 'stated' | 'estimated' | 'unknown';

export interface FluidItem {
  container: FluidContainer;
  count: number;
  ouncesEach: number | null;
  ouncesTotal: number;
  confidence: FluidConfidence;
  /** The patient's own words for this item. */
  quote: string;
}

/**
 * Size anchors, in ounces. These are the phrases Heather offers the patient
 * ("a regular coffee cup, about the size of a soda can, or a big mug?") — a
 * concrete choice is answerable; "how many ounces?" is not.
 */
export const CONTAINER_SIZE_ANCHORS: Record<string, number> = {
  small_cup: 8,
  soda_can: 12,
  big_mug: 16,
  travel_mug: 20,
  large_takeout: 32,
};

/** Plain-language anchor descriptions, for the prompt and the clarifying question. */
export const SIZE_ANCHOR_PHRASES: Array<{ key: string; phrase: string; ounces: number }> = [
  { key: 'small_cup', phrase: 'a regular coffee cup', ounces: 8 },
  { key: 'soda_can', phrase: 'about the size of a soda can', ounces: 12 },
  { key: 'big_mug', phrase: 'a big mug', ounces: 16 },
  { key: 'travel_mug', phrase: 'a travel mug', ounces: 20 },
  { key: 'large_takeout', phrase: 'a large takeout cup', ounces: 32 },
];

/**
 * Default ounces for a container when the patient names one without a size.
 * Only used AFTER a clarifying question was already asked (or the cap was
 * hit); the result is `estimated`, never `stated`.
 */
const CONTAINER_DEFAULT_OUNCES: Record<FluidContainer, number> = {
  cup: 8,
  mug: 16,
  glass: 8,
  bottle: 16,
  can: 12,
  bowl: 8,
  other: 8,
};

/** At most two clarifying questions about fluids per call. */
export const MAX_FLUID_CLARIFYING_QUESTIONS = 2;

/** "a lot", "quite a bit" — a quantity word that carries no quantity. */
const VAGUE_QUANTITY_PATTERNS: RegExp[] = [
  /\b(a lot|lots|quite a bit|a fair amount|plenty|a good amount|a bunch|too much|a ton)\b/i,
  /\b(not much|a little|a bit|some|hardly any)\b/i,
  /\b(mucho|bastante|un poco|poco)\b/i,
];

export function isVagueQuantity(text: string): boolean {
  const value = (text ?? '').trim();
  if (!value) return false;
  // A number anywhere in the answer means it is not purely vague.
  if (/\d/.test(value) || /\b(one|two|three|four|five|six|seven|eight|nine|ten)\b/i.test(value)) {
    return false;
  }
  return VAGUE_QUANTITY_PATTERNS.some((pattern) => pattern.test(value));
}

const WORD_NUMBERS: Record<string, number> = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
  seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  couple: 2, few: 3, half: 0.5,
};

function parseCount(token: string | undefined): number | null {
  if (!token) return null;
  const numeric = Number.parseFloat(token);
  if (Number.isFinite(numeric)) return numeric;
  const word = WORD_NUMBERS[token.toLowerCase()];
  return word ?? null;
}

const CONTAINER_ALIASES: Array<{ pattern: RegExp; container: FluidContainer }> = [
  { pattern: /\bmugs?\b/i, container: 'mug' },
  { pattern: /\bglass(?:es)?\b/i, container: 'glass' },
  { pattern: /\bbottles?\b/i, container: 'bottle' },
  { pattern: /\bcans?\b/i, container: 'can' },
  { pattern: /\bbowls?\b/i, container: 'bowl' },
  { pattern: /\bcups?\b/i, container: 'cup' },
];

/**
 * Parse one spoken fluid mention into an item.
 *
 * Returns `confidence: 'stated'` only when the patient gave an explicit size
 * (ounces, or a named anchor like "soda can"). A bare count plus a container
 * ("two cups of coffee") comes back with `ouncesEach: null` — that is the
 * signal to ASK, not to assume.
 */
export function parseFluidMention(text: string): FluidItem | null {
  const value = (text ?? '').trim();
  if (!value) return null;

  // Explicit ounces: "a 16 ounce mug", "20 oz"
  const ounceMatch = value.match(/(\d+(?:\.\d+)?)\s*(?:oz|ounces?)\b/i);
  const containerMatch = CONTAINER_ALIASES.find((alias) => alias.pattern.test(value));
  const container: FluidContainer = containerMatch?.container ?? 'other';

  // Count: "two cups", "a couple of glasses", "2 large mugs".
  //
  // Two traps, both seen in real answers:
  //  - "a couple of glasses" opens with "a", itself a count word, so the FIRST
  //    count word before the container is wrong; take the nearest one.
  //  - "two cups, about the size of a soda can" mentions a second container
  //    ("can") inside the size anchor, so anchor on the EARLIEST container
  //    mention or the count collapses to the anchor's "a".
  const count = (() => {
    if (!containerMatch) return null;
    const containerIndex = Math.min(
      ...CONTAINER_ALIASES.map((alias) => {
        const index = value.search(alias.pattern);
        return index < 0 ? Number.POSITIVE_INFINITY : index;
      })
    );
    if (!Number.isFinite(containerIndex)) return null;
    // Strip any size measurement first: in "two 16 ounce mugs" the 16 belongs
    // to the ounces, not to the number of mugs.
    const before = value
      .slice(0, containerIndex)
      .replace(/\b\d+(?:\.\d+)?\s*(?:oz|ounces?|ml|milliliters?)\b/gi, ' ');
    const countWords = [
      ...before.matchAll(
        /\b(\d+(?:\.\d+)?|a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|couple|few|half)\b/gi
      ),
    ];
    const nearest = countWords[countWords.length - 1]?.[1];
    return parseCount(nearest) ?? 1;
  })();

  if (ounceMatch) {
    const ouncesEach = Number.parseFloat(ounceMatch[1]);
    const effectiveCount = count ?? 1;
    return {
      container,
      count: effectiveCount,
      ouncesEach,
      ouncesTotal: Math.round(ouncesEach * effectiveCount),
      confidence: 'stated',
      quote: value,
    };
  }

  // A named size anchor counts as stated ("about the size of a soda can").
  for (const anchor of SIZE_ANCHOR_PHRASES) {
    const anchorWords = anchor.phrase.replace(/^(a|about the size of a)\s+/i, '');
    if (new RegExp(`\\b${anchorWords.replace(/\s+/g, '\\s+')}\\b`, 'i').test(value)) {
      const effectiveCount = count ?? 1;
      return {
        container,
        count: effectiveCount,
        ouncesEach: anchor.ounces,
        ouncesTotal: Math.round(anchor.ounces * effectiveCount),
        confidence: 'stated',
        quote: value,
      };
    }
  }

  if (count == null) {
    // No number and no container: only meaningful if it is a vague quantity.
    return isVagueQuantity(value)
      ? {
          container: 'other',
          count: 0,
          ouncesEach: null,
          ouncesTotal: 0,
          confidence: 'unknown',
          quote: value,
        }
      : null;
  }

  // A count with a container but no size — the case that needs the question.
  return {
    container,
    count,
    ouncesEach: null,
    ouncesTotal: 0,
    confidence: 'unknown',
    quote: value,
  };
}

/**
 * Apply a size to an item whose size was unknown. Used after the patient
 * answers the clarifying question, or when the question cap is reached.
 */
export function resolveItemOunces(
  item: FluidItem,
  options: { ouncesEach?: number | null; assumeDefault?: boolean } = {}
): FluidItem {
  if (item.ouncesEach != null) return item;
  const stated = options.ouncesEach;
  if (stated != null && Number.isFinite(stated) && stated > 0) {
    return {
      ...item,
      ouncesEach: stated,
      ouncesTotal: Math.round(stated * item.count),
      confidence: 'stated',
    };
  }
  if (!options.assumeDefault) return item;
  const fallback = CONTAINER_DEFAULT_OUNCES[item.container];
  return {
    ...item,
    ouncesEach: fallback,
    ouncesTotal: Math.round(fallback * item.count),
    // Never "stated" — we chose this number, the patient did not.
    confidence: 'estimated',
  };
}

export interface FluidIntakeTotal {
  ouncesTotal: number;
  confidence: FluidConfidence;
  items: FluidItem[];
}

/**
 * Total the day's items. The total is only as good as its weakest item: one
 * unquantified item makes the whole total `unknown`, because a total that
 * silently omits "and a lot of juice" is worse than no total.
 */
export function totalFluidIntake(items: FluidItem[]): FluidIntakeTotal {
  const clean = items.filter(Boolean);
  if (clean.length === 0) {
    return { ouncesTotal: 0, confidence: 'unknown', items: [] };
  }
  const anyUnknown = clean.some((item) => item.confidence === 'unknown');
  const anyEstimated = clean.some((item) => item.confidence === 'estimated');
  const ouncesTotal = clean.reduce((sum, item) => sum + (item.ouncesTotal || 0), 0);
  const confidence: FluidConfidence = anyUnknown
    ? 'unknown'
    : anyEstimated
      ? 'estimated'
      : 'stated';
  return { ouncesTotal: Math.round(ouncesTotal), confidence, items: clean };
}

/** The clarifying question, with the concrete anchors that make it answerable. */
export function buildSizeClarifyingQuestion(
  item: Pick<FluidItem, 'container' | 'count'>,
  language: 'en' | 'es' = 'en'
): string {
  const noun = item.container === 'other' ? 'cup' : item.container;
  if (language === 'es') {
    return `¿Ese ${noun} es una taza de café normal, del tamaño de una lata de refresco, o un tarro grande?`;
  }
  return `Is that a regular coffee cup, about the size of a soda can, or a big mug?`;
}

/** The question asked when the patient gives no quantity at all. */
export function buildWhatDidYouDrinkQuestion(language: 'en' | 'es' = 'en'): string {
  return language === 'es'
    ? '¿Qué tomó hoy, y más o menos cuántos?'
    : 'What did you drink today, and about how many?';
}

/**
 * The spoken comparison against the limit.
 *
 * Two rules from the session: state the total AND the limit in the same unit,
 * and NEVER say "you're under your target" when the total is unknown — that is
 * exactly what Heather said to Jeanette off "two cups of coffee".
 */
export function buildFluidComparisonLine(input: {
  total: FluidIntakeTotal;
  limitMl?: number | null;
  language?: 'en' | 'es';
}): string {
  const language = input.language ?? 'en';
  const { total } = input;
  const limitOunces =
    input.limitMl != null && input.limitMl > 0 ? Math.round(input.limitMl / ML_PER_OUNCE) : null;

  if (total.confidence === 'unknown') {
    return language === 'es'
      ? 'No tengo suficiente para sumar su total de hoy, así que lo dejo anotado como no cuantificado.'
      : "I don't have enough to add up today's total, so I'm noting it as not quantified.";
  }

  const about = total.confidence === 'estimated' ? (language === 'es' ? 'unos ' : 'about ') : '';
  if (limitOunces == null) {
    return language === 'es'
      ? `Eso es ${about}${total.ouncesTotal} onzas hasta ahora hoy.`
      : `That's ${about}${total.ouncesTotal} ounces so far today.`;
  }
  return language === 'es'
    ? `Eso es ${about}${total.ouncesTotal} onzas, y su límite es ${limitOunces}.`
    : `That's ${about}${total.ouncesTotal} ounces, and your limit is ${limitOunces}.`;
}

const TRUE_FLAG_VALUES = new Set(['1', 'true', 'yes', 'on']);

/**
 * FEATURE_PROBE_SPECIFICS. OFF (default) = the fluid prompt is byte-identical
 * to today's ("always use cups"). Parsed inline, like SOB_PROBING_V2, because
 * packages/models and packages/triage do not import the API's feature-flags
 * module. Registered in feature-flags.ts + .env.example for /health.
 */
export function isProbeSpecificsEnabled(): boolean {
  return TRUE_FLAG_VALUES.has((process.env.FEATURE_PROBE_SPECIFICS || '').trim().toLowerCase());
}

/**
 * The fluid-quantification prompt block (flag ON only).
 *
 * Replaces the standing "always use cups, never ounces" instruction while the
 * flag is on: the point of the block is that a "cup" is not a unit until the
 * patient says how big it is.
 */
export function buildFluidQuantificationBlock(language: 'en' | 'es' = 'en'): string {
  if (language === 'es') {
    return [
      '=== CUANTIFIQUE LOS LÍQUIDOS ===',
      '- "Dos tazas" no es una cantidad hasta saber el TAMAÑO. El tamaño de las tazas varía mucho de una persona a otra — dos tazas de un tarro grande es mucho más que dos tazas pequeñas — así que el número solo nunca alcanza; hay que fijar el tamaño.',
      '- Haga primero UNA pregunta con opciones concretas: "¿Es una taza de café normal, del tamaño de una lata de refresco, o un tarro grande?" (más o menos 8, 12 y 16 onzas).',
      '- Si esas opciones no coinciden con lo que usa, indague el tamaño con algo que pueda imaginar con su propio cuerpo u objetos cotidianos: "¿Qué tan grande es la taza — cabe en una mano, o es como el doble del tamaño de su mano?", o "¿Es un vasito de papel, una taza normal, o un vaso alto para llevar?" Use su descripción para acercarse al tamaño en onzas.',
      '- Si dicen "bastante", "mucho" o "un poco", pregunte: "¿Qué tomó hoy, y más o menos cuántos?"',
      '- Máximo DOS preguntas de aclaración sobre líquidos por llamada. Después registre lo que tenga como estimado.',
      '- NUNCA diga que está por debajo de su límite si no pudo sumar un total.',
      '- Diga el total y el límite en la misma unidad.',
    ].join('\n');
  }
  return [
    '=== QUANTIFY FLUIDS ===',
    '- "Two cups" is not an amount until you know the SIZE. Cup and mug sizes vary a lot from person to person — two cups from a big travel mug is far more than two small cups — so a count alone is never enough; you must anchor the size.',
    '- Ask ONE question with concrete choices first: "Is that a regular coffee cup, about the size of a soda can, or a big mug?" (roughly 8, 12, and 16 ounces).',
    '- If those choices do not fit what they actually use, probe the size with something they can picture with their own body or everyday objects: "About how big is the cup — does it fit in one hand, or is it more like twice the size of your hand?", or "Is it a small paper cup, a regular mug, or a tall to-go cup?" Use their own description to land on the closest ounce size.',
    '- When they say "a lot", "quite a bit", or "not much", ask: "What did you drink today, and about how many?" Those words are not answers.',
    '- Ask at MOST TWO clarifying questions about fluids in one call. After that, record what you have as an estimate and move on — do not interrogate.',
    '- NEVER tell the patient they are under (or over) their limit unless you could actually add up a total. If you could not, say you are noting it as not quantified.',
    '- When you do state a total, give the total AND their limit in the same unit, in ounces.',
    '- Count ALL fluids: water, coffee, tea, juice, soda, milk, soup, jello, ice cream.',
  ].join('\n');
}

/** Dashboard rendering — "unknown" must read as not quantified, never as a number. */
export function formatFluidTotalForDashboard(total: FluidIntakeTotal): string {
  if (total.confidence === 'unknown') return 'not quantified';
  const suffix = total.confidence === 'estimated' ? ' (estimated)' : '';
  return `${total.ouncesTotal} oz${suffix}`;
}

// ---------------------------------------------------------------------------
// The tool (dark behind FEATURE_PROBE_SPECIFICS)
// ---------------------------------------------------------------------------

/**
 * `log_fluid_intake` — the structured record that replaces "heavier drinking"
 * as a free-text note. Advertised only when FEATURE_PROBE_SPECIFICS is on.
 *
 * The schema is deliberately shaped so the model CANNOT record a total without
 * declaring how sure it is: `confidence` is required, and `unknown` is a legal,
 * expected answer.
 */
export function getFluidIntakeTool() {
  return {
    type: 'function' as const,
    function: {
      name: 'log_fluid_intake',
      description:
        "Record what the patient drank today, once you have asked enough to know. Call it silently. If the patient gave no amount you could add up (\"a lot\", \"quite a bit\"), still call it with confidence 'unknown' and the quote — that is a real finding, not a failure.",
      parameters: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            description: 'One entry per drink the patient described.',
            items: {
              type: 'object',
              properties: {
                container: {
                  type: 'string',
                  enum: [...FLUID_CONTAINERS],
                  description: 'What they drank it from, in their words.',
                },
                count: { type: 'number', description: 'How many of that container.' },
                ouncesEach: {
                  type: ['number', 'null'],
                  description:
                    'Ounces per container when the patient stated or chose a size; null when they did not.',
                },
                quote: { type: 'string', description: "The patient's own words for this drink." },
              },
              required: ['container', 'count', 'quote'],
            },
          },
          confidence: {
            type: 'string',
            enum: ['stated', 'estimated', 'unknown'],
            description:
              "stated = the patient gave sizes; estimated = you applied a size anchor after asking, or hit the two-question cap; unknown = no amount you could total. Never claim 'stated' for a number you chose.",
          },
        },
        required: ['items', 'confidence'],
      },
    },
  };
}

export interface FluidIntakeToolResult {
  status: 'success' | 'error';
  recorded: boolean;
  ouncesTotal: number | null;
  confidence: FluidConfidence;
  /** What Heather should say, already limit-aware and honesty-checked. */
  speakToPatient: string;
  error?: string;
}

/**
 * Validate and total a `log_fluid_intake` call.
 *
 * Pure: the caller persists. The model's claimed confidence can only be
 * DOWNGRADED here — an item with no size can never yield a "stated" total, no
 * matter what the model asserted.
 */
export function evaluateFluidIntakeToolCall(
  args: {
    items?: Array<{
      container?: string;
      count?: number;
      ouncesEach?: number | null;
      quote?: string;
    }>;
    confidence?: string;
  },
  options: { limitMl?: number | null; language?: 'en' | 'es' } = {}
): FluidIntakeToolResult {
  const rawItems = Array.isArray(args?.items) ? args.items : [];
  if (rawItems.length === 0) {
    return {
      status: 'error',
      recorded: false,
      ouncesTotal: null,
      confidence: 'unknown',
      speakToPatient: '',
      error: 'items is required (at least one drink, or one entry carrying the vague quote)',
    };
  }

  const items: FluidItem[] = rawItems.map((raw) => {
    const container = (FLUID_CONTAINERS as readonly string[]).includes(raw?.container ?? '')
      ? (raw!.container as FluidContainer)
      : 'other';
    const count = Number.isFinite(raw?.count) ? Number(raw!.count) : 0;
    const ouncesEach =
      raw?.ouncesEach != null && Number.isFinite(raw.ouncesEach) && Number(raw.ouncesEach) > 0
        ? Number(raw.ouncesEach)
        : null;
    return {
      container,
      count,
      ouncesEach,
      ouncesTotal: ouncesEach != null ? Math.round(ouncesEach * count) : 0,
      // The item's own confidence follows the evidence, not the model's claim.
      confidence: ouncesEach != null ? 'stated' : 'unknown',
      quote: typeof raw?.quote === 'string' ? raw.quote : '',
    };
  });

  const total = totalFluidIntake(items);
  // The model may say "estimated" for sizes it inferred after asking; honour
  // that only as a downgrade from stated, never as an upgrade from unknown.
  const claimed = args?.confidence;
  const confidence: FluidConfidence =
    total.confidence === 'stated' && claimed === 'estimated' ? 'estimated' : total.confidence;
  const resolved: FluidIntakeTotal = { ...total, confidence };

  return {
    status: 'success',
    recorded: true,
    ouncesTotal: confidence === 'unknown' ? null : resolved.ouncesTotal,
    confidence,
    speakToPatient: buildFluidComparisonLine({
      total: resolved,
      limitMl: options.limitMl ?? null,
      language: options.language ?? 'en',
    }),
  };
}
