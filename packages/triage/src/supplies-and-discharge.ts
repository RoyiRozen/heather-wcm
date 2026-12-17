/**
 * Supplies and discharge confusion (CTP #3 Block 2.4, 2026-08-25).
 *
 * Jeanette's Aug 21 test call, in two sentences she said in passing:
 *   "They didn't give me all the equipment that I needed."
 *   "They told me to stop some meds and restart other meds... I'm feeling
 *    confused and overwhelmed."
 * Heather acknowledged both and moved on.
 *
 * Kay's response is the whole design: "Supplies can be anything from a commode
 * to a walker to oxygen... She left it very generic. But that could have been
 * oxygen." A missing commode is an inconvenience. Missing oxygen is an
 * emergency wearing the same words. The only way to tell them apart is to ask
 * WHICH — so "which supplies are missing?" is the feature, and the oxygen
 * branch is why it cannot wait for the next call.
 *
 * The discharge-confusion half has the opposite shape: Heather must NOT
 * resolve it. She records what the patient believes they were told, in their
 * words, and hands it to the care team. A voice agent telling a heart-failure
 * patient which medicines to stop is the one thing this system must never do.
 *
 * Pure functions — no DB, no model.
 */

export const SUPPLY_CATEGORIES = [
  'oxygen',
  'mobility',
  'bathroom',
  'monitoring',
  'medication_supplies',
  'other',
] as const;
export type SupplyCategory = (typeof SUPPLY_CATEGORIES)[number];

export const SUPPLY_CATEGORY_LABELS: Record<SupplyCategory, string> = {
  oxygen: 'oxygen',
  mobility: 'mobility equipment',
  bathroom: 'bathroom equipment',
  monitoring: 'monitoring equipment',
  medication_supplies: 'medication supplies',
  other: 'other equipment',
};

const SUPPLY_PATTERNS: Array<{ category: SupplyCategory; patterns: RegExp[] }> = [
  {
    // First, and deliberately broad: anything the patient ties to breathing.
    category: 'oxygen',
    patterns: [
      /\b(oxygen|o2|concentrator|nebuli[sz]er|cpap|bipap|inhaler|breathing machine|air tank)\b/i,
      /\b(oxígeno|nebulizador|tanque de aire)\b/i,
    ],
  },
  {
    category: 'mobility',
    patterns: [
      /\b(walker|rollator|cane|wheelchair|crutches|scooter|lift|grab bars?)\b/i,
      /\b(andador|bastón|silla de ruedas|muletas)\b/i,
    ],
  },
  {
    category: 'bathroom',
    patterns: [
      /\b(commode|bedside toilet|shower chair|shower seat|bath (?:bench|seat|chair)|toilet (?:riser|seat))\b/i,
      /\b(silla de baño|inodoro portátil)\b/i,
    ],
  },
  {
    category: 'monitoring',
    patterns: [
      /\b(scale|scales|weighing machine|blood pressure (?:cuff|monitor|machine)|bp cuff|pulse ox|oximeter|thermometer|glucometer|monitor)\b/i,
      /\b(báscula|tensiómetro|oxímetro|termómetro)\b/i,
    ],
  },
  {
    category: 'medication_supplies',
    patterns: [
      /\b(pill (?:box|organi[sz]er|dispenser)|syringes?|needles?|test strips?|lancets?|insulin pen|dressings?|bandages?)\b/i,
      /\b(pastillero|jeringas?|agujas?|tiras de prueba)\b/i,
    ],
  },
];

/** Does the patient's answer name anything at all, or is it still "supplies"? */
export function isGenericSupplyMention(text: string | null | undefined): boolean {
  const value = (text ?? '').trim();
  if (!value) return true;
  const named = SUPPLY_PATTERNS.some(({ patterns }) =>
    patterns.some((pattern) => pattern.test(value))
  );
  return !named;
}

export interface SupplyItem {
  category: SupplyCategory;
  quote: string;
}

/**
 * Itemise what the patient named. One entry per category mentioned — the
 * point is the list, not a single label, because "a walker and the oxygen"
 * must not collapse into one row that loses the oxygen.
 */
export function classifySupplies(text: string | null | undefined): SupplyItem[] {
  const value = (text ?? '').trim();
  if (!value) return [];
  const found: SupplyItem[] = [];
  for (const { category, patterns } of SUPPLY_PATTERNS) {
    if (patterns.some((pattern) => pattern.test(value))) {
      found.push({ category, quote: value.slice(0, 240) });
    }
  }
  if (found.length === 0) {
    return [{ category: 'other', quote: value.slice(0, 240) }];
  }
  return found;
}

/**
 * Does anything in this list need to be handled now rather than filed?
 *
 * Oxygen, or anything the patient ties to their breathing. Kay's warning
 * exactly: "she left it very generic, but that could have been oxygen."
 */
export function suppliesNeedUrgentTier(
  items: SupplyItem[],
  rawText?: string | null
): boolean {
  if (items.some((item) => item.category === 'oxygen')) return true;
  const text = (rawText ?? '').trim();
  if (!text) return false;
  // The patient linking missing equipment to breathing, even without naming
  // oxygen: "I can't breathe without the machine they were supposed to send."
  return /\b(breath|breathing|can'?t breathe|short of breath|respirar|sin aire)\b/i.test(text);
}

/** The probe. Concrete, because "supplies" is exactly the word that failed. */
export function buildSuppliesProbe(language: 'en' | 'es' = 'en'): string {
  return language === 'es'
    ? '¿Cuáles son los equipos que le faltan?'
    : 'Which supplies are missing?';
}

/** Care-team item text — the itemised list, never the generic word. */
export function buildSuppliesItemText(items: SupplyItem[]): string {
  if (items.length === 0) return 'Patient reports missing equipment (not itemised).';
  const labels = items.map((item) => SUPPLY_CATEGORY_LABELS[item.category]);
  return `Missing equipment reported: ${labels.join(', ')}.`;
}

// ---------------------------------------------------------------------------
// Discharge confusion
// ---------------------------------------------------------------------------

const DISCHARGE_CONFUSION_PATTERNS: RegExp[] = [
  /\b(told me to|said to)\b[^.]{0,40}\b(stop|start|restart|hold|change|switch)\b[^.]{0,20}\b(meds?|medications?|pills?)\b/i,
  /\b(stop some|start some|restart|changed my)\b[^.]{0,20}\b(meds?|medications?|pills?)\b/i,
  /\b(confus(?:ed|ing)|overwhelmed|not sure what|don'?t know what|unclear)\b[^.]{0,40}\b(take|taking|meds?|medications?|instructions?|supposed to)\b/i,
  /\b(instructions?)\b[^.]{0,25}\b(unclear|confusing|didn'?t understand|hard to follow)\b/i,
  /\b(me dijeron que)\b[^.]{0,40}\b(pare|suspenda|empiece|cambie)\b/i,
  /\b(confundid|abrumad|no s(?:é|e) qu(?:é|e) tomar)/i,
];

/** Is the patient telling us their discharge instructions did not land? */
export function detectsDischargeConfusion(text: string | null | undefined): boolean {
  const value = (text ?? '').trim();
  if (!value) return false;
  return DISCHARGE_CONFUSION_PATTERNS.some((pattern) => pattern.test(value));
}

/**
 * Care-team item text. Records what the patient BELIEVES, marked as such —
 * this is a reconciliation task, not a statement of the regimen.
 */
export function buildDischargeConfusionItemText(quote: string): string {
  const detail = quote.trim().slice(0, 300);
  return `Patient is unsure what they were told to stop, start, or change at discharge. In their words: "${detail}" — medication list needs reconciling with them.`;
}

/**
 * Phrases Heather may never say when the patient is confused about their
 * medicines. She records and hands off; she does not prescribe. Pinned by test.
 */
export const FORBIDDEN_MEDICATION_DIRECTIVES = [
  'you should take',
  'you should hold',
  'you should stop',
  'you should start',
  'stop taking',
  'start taking',
  "don't take",
  'do not take',
] as const;

/** Prompt block (flag ON only). */
export function buildSuppliesAndDischargeBlock(language: 'en' | 'es' = 'en'): string {
  if (language === 'es') {
    return [
      '=== EQUIPOS Y CONFUSIÓN AL ALTA ===',
      `- Si menciona equipos, suministros o una entrega que no llegó, pregunte: "${buildSuppliesProbe('es')}" y anote CADA cosa. "Suministros" a secas no sirve: puede ser una silla de baño o puede ser oxígeno.`,
      '- Oxígeno, o cualquier cosa que el paciente relacione con su respiración: trátelo como urgente en esta misma llamada, no como una tarea para después.',
      '- Para lo demás: dígale que su equipo de cuidado se encargará de conseguirlo. No nombre a ninguna persona.',
      '- Si dice que le indicaron parar, empezar o cambiar medicamentos y no está seguro, haga el repaso de medicamentos uno por uno EN ESTA llamada y registre lo que él entiende.',
      '- NUNCA le diga qué tomar, qué suspender ni qué reiniciar. Usted registra; el equipo de cuidado decide.',
    ].join('\n');
  }
  return [
    '=== EQUIPMENT AND DISCHARGE CONFUSION ===',
    `- If they mention equipment, supplies, or a delivery that did not arrive, ask: "${buildSuppliesProbe('en')}" and record EVERY item. "Supplies" on its own is not an answer — it could be a shower chair, or it could be oxygen.`,
    '- Oxygen, or anything they tie to their breathing: treat it as urgent on THIS call, not as a task for later.',
    '- For everything else: tell them their care team will work on getting it. Name no one.',
    '- If they say they were told to stop, start, or change medicines and are unsure, run the one-by-one medication walk on THIS call and record what they understand their instructions to be.',
    '- NEVER tell them what to take, hold, stop, or restart. You record what they believe; the care team decides and confirms. This holds even when the answer seems obvious.',
  ].join('\n');
}
