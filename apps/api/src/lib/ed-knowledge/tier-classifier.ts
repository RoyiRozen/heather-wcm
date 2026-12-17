/**
 * Tier classification for ED symptom reports: RED / YELLOW / GREEN against
 * Brock's knowledge bank.
 *
 * `TierClassifier` is the seam the plan asks for: the knowledge-bank lexical
 * classifier below is the always-available baseline; a model classifier or JEP
 * (TypeSafe System One — never in the wcm-pilot runtime, no BAA) can sit in
 * front of it via `combineTierClassifiers`. Whatever the primary says:
 *   - under the confidence threshold, the HIGHER tier wins;
 *   - a lexical RED hit on a cross-cutting or 911-level term is never
 *     downgraded by another classifier.
 *
 * The output is advisory. It tells Heather which tier the words point at and
 * which assessment questions to ask; the page itself still goes through
 * `create_escalation` → processEscalationToolCall, the single chokepoint.
 */
import { affirmedTokensBySentence, contentTokens, isImprovingSentence, matchPhrase, matchPhraseInSentences, stem } from './text-match';
import type { EdTier, KbCondition, KbGlobal, KbRedFlag, KbText } from './types';
import { isEdWhereToGoEnabled } from '../../../../../packages/triage/src/ed-pilot/settings';

/**
 * ED_WHERE_TO_GO polish round (R3 final F-22): the bank's own words rewritten
 * where they say something Heather must not do (the bank JSON is generated
 * from Brock's files and is never hand-edited). "Help arranging one" reads as
 * Heather booking it; she never books. Switch off = the bank's text.
 */
const KB_QUESTION_SWAPS: ReadonlyArray<{ from: string; to: string }> = [
  { from: 'or do you still need help arranging one?', to: 'or do you still need to make one?' },
];

export function kbQuestionText(text: string): string {
  if (!isEdWhereToGoEnabled()) return text;
  return KB_QUESTION_SWAPS.reduce((out, swap) => out.split(swap.from).join(swap.to), text);
}

export const TIER_ORDER: Record<EdTier, number> = { GREEN: 0, YELLOW: 1, RED: 2 };
export const higherTier = (a: EdTier, b: EdTier): EdTier => (TIER_ORDER[a] >= TIER_ORDER[b] ? a : b);

export const RISK_FACTOR_KEYS = [
  'age_over_65',
  'immunocompromised',
  'pregnancy',
  'chronic_disease',
  'recent_surgery',
  'prior_icu_intubation',
] as const;
export type RiskFactorKey = (typeof RISK_FACTOR_KEYS)[number];

export interface TierMatch {
  id: string;
  concept: string;
  tier: EdTier;
  phrase: string;
  kind: 'cross_cutting' | 'emergency_trigger' | 'red_flag' | 'on_track';
  coverage: number;
}

export interface TierClassification {
  /** UNCLEAR = nothing in the bank matched; ask the assessment questions. */
  tier: EdTier | 'UNCLEAR';
  confidence: number;
  matches: TierMatch[];
  /** Risk modifiers that raised the tier, with the rule that fired. */
  modifiersApplied: string[];
  classifier: string;
}

export interface TierClassifierInput {
  text: string;
  conditions: KbCondition[];
  global: KbGlobal;
  riskFactors?: RiskFactorKey[];
}

export interface TierClassifier {
  readonly name: string;
  classify(input: TierClassifierInput): Promise<TierClassification>;
}

// ─── Lexical baseline ────────────────────────────────────────────────────────

/**
 * Match a flag against the report. YELLOW phrases are not matched inside a
 * sentence that only describes improvement ("the swelling decreases"); RED
 * phrases always are — improvement language never suppresses a RED.
 */
/** Words of the condition's own presenting complaint ("chest pain", "abdominal pain"). */
const PRESENTING: Partial<Record<string, string>> = {
  low_risk_chest_pain: 'chest pain discomfort',
  abdominal_pain: 'abdominal pain',
  cellulitis: 'redness swelling',
  uti: 'burning urination',
  pneumonia: 'cough',
};
export function presentingTokensFor(conditions: KbCondition[]): Set<string> | undefined {
  const words = conditions.map((c) => PRESENTING[c.id]).filter(Boolean).join(' ');
  return words ? new Set(contentTokens(words)) : undefined;
}

function flagMatches(sentences: string[][], flag: KbRedFlag, kind: TierMatch['kind'], presenting?: Set<string>): TierMatch[] {
  const out: TierMatch[] = [];
  const candidates = kind === 'cross_cutting' ? [flag.concept, ...flag.patientPhrases] : flag.patientPhrases;
  const worseningOnly = sentences.filter((s) => !isImprovingSentence(s));
  for (const phrase of candidates) {
    const tier: EdTier = flag.redPhrases?.includes(phrase) ? 'RED' : flag.tier;
    const best = matchPhraseInSentences(tier === 'RED' ? sentences : worseningOnly, phrase, presenting);
    if (best) out.push({ id: flag.id, concept: flag.concept, tier, phrase: best.fragment, kind, coverage: best.coverage });
  }
  return out;
}

/**
 * ED pilot program (CODE_MAP correction 8, invariant 1): words that say a
 * symptom is getting worse, constant, severe or on the move. A sentence with
 * one of them is never on-track evidence: "my belly pain is getting worse" used
 * to match the expected-course text "Mild to moderate abdominal pain ...
 * improves gradually" and came back GREEN (reassure). It now gets no GREEN.
 */
const WORSENING_FOR_REASSURANCE = new Set(
  [
    'worse', 'worsen', 'worsening', 'worst', 'constant', 'severe', 'spread', 'spreading', 'move', 'moved', 'moving',
    'bigger', 'stronger', 'sharper', 'intense', 'unbearable', 'terrible', 'increase', 'increasing', 'noimprove',
  ].map(stem)
);

/** A worsening word in a sentence that is not itself an improvement ("less intense" is improving). */
export function isWorseningSentence(sentence: string[]): boolean {
  return sentence.some((t) => WORSENING_FOR_REASSURANCE.has(t)) && !isImprovingSentence(sentence);
}

function textMatches(sentences: string[][], items: KbText[], tier: EdTier, kind: TierMatch['kind'], presenting?: Set<string>): TierMatch[] {
  return items.flatMap((item) => {
    const m = matchPhraseInSentences(sentences, item.text, presenting);
    return m ? [{ id: item.id, concept: item.text, tier, phrase: m.fragment, kind, coverage: m.coverage }] : [];
  });
}

/**
 * Symptom cues per contextual modifier, taken from the guide's own wording
 * ("Contextual Modifiers" section, `edkb:global:risk-modifier:*`). A modifier
 * only moves a tier when the patient's words hit its cue — a high-risk patient
 * who is simply improving is not paged.
 */
export const RISK_MODIFIER_CUES: Record<RiskFactorKey, { modifierId: string; cues: string[] }> = {
  age_over_65: { modifierId: 'edkb:global:risk-modifier:age', cues: ['confusion', 'confused', 'fell', 'fall', 'falls', 'not myself'] },
  immunocompromised: { modifierId: 'edkb:global:risk-modifier:immunocompromised-status', cues: ['fever', 'chills', 'temperature', 'shaking'] },
  pregnancy: { modifierId: 'edkb:global:risk-modifier:pregnancy', cues: ['fever', 'abdominal pain', 'belly pain', 'stomach pain', 'burning urination', 'urinary', 'vaginal bleeding'] },
  chronic_disease: { modifierId: 'edkb:global:risk-modifier:chronic-disease', cues: ['short of breath', 'swelling', 'blood sugar', 'sugar high', 'wheezing', 'weight gain'] },
  recent_surgery: { modifierId: 'edkb:global:risk-modifier:recent-surgery-or-procedures', cues: ['abdominal pain', 'belly pain', 'stomach pain', 'wound', 'incision', 'drainage'] },
  prior_icu_intubation: { modifierId: 'edkb:global:risk-modifier:prior-high-risk-history', cues: ['short of breath', 'wheezing', 'inhaler', 'breathing'] },
};

/**
 * Contextual modifiers ("adjust the threshold for escalation"):
 *  - GREEN or UNCLEAR → YELLOW when the patient's words hit the modifier's cue;
 *  - YELLOW → RED only where the guide ties modifier and symptom together:
 *    prior intubation/ICU with an asthma/COPD red flag ("high-risk patient").
 *    (Older adult + confusion is already RED via cross-cutting altered mental status.)
 */
export function applyRiskModifiers(
  tier: EdTier | 'UNCLEAR',
  text: string,
  matches: TierMatch[],
  riskFactors: RiskFactorKey[]
): { tier: EdTier | 'UNCLEAR'; applied: string[] } {
  const applied: string[] = [];
  let out = tier;
  if (out === 'GREEN' || out === 'UNCLEAR') {
    for (const key of riskFactors) {
      const { modifierId, cues } = RISK_MODIFIER_CUES[key];
      const cue = cues.find((c) => matchPhrase(text, c));
      if (cue) {
        applied.push(`${key} + "${cue}": ${out}→YELLOW (${modifierId})`);
        out = 'YELLOW';
        break;
      }
    }
  }
  if (
    out === 'YELLOW' &&
    riskFactors.includes('prior_icu_intubation') &&
    matches.some((m) => m.kind === 'red_flag' && m.id.startsWith('edkb:asthma_copd:'))
  ) {
    applied.push('prior_icu_intubation + asthma/COPD red flag: YELLOW→RED (guide: high-risk patient)');
    out = 'RED';
  }
  return { tier: out, applied };
}

export class KnowledgeBankTierClassifier implements TierClassifier {
  readonly name = 'knowledge_bank_lexical_v1';

  async classify(input: TierClassifierInput): Promise<TierClassification> {
    return this.classifySync(input);
  }

  classifySync({ text, conditions, global, riskFactors = [] }: TierClassifierInput): TierClassification {
    const sentences = affirmedTokensBySentence(text);
    const presenting = presentingTokensFor(conditions);
    const matches: TierMatch[] = [
      ...global.crossCuttingRedFlags
        // A cross-cutting flag exempted for every one of this patient's conditions
        // (chest soreness for a low-risk chest pain patient) is left to the
        // condition's own RED concepts.
        .filter((f) => !(f.exemptFor?.length && conditions.length && conditions.every((c) => f.exemptFor!.includes(c.id))))
        .flatMap((f) => flagMatches(sentences, f, 'cross_cutting', presenting)),
      ...conditions.flatMap((c) => textMatches(sentences, c.emergencyTriggers, 'RED', 'emergency_trigger', presenting)),
      ...conditions.flatMap((c) => c.redFlags.flatMap((f) => flagMatches(sentences, f, 'red_flag', presenting))),
    ];
    const concerning = matches.filter((m) => m.tier !== 'GREEN');
    // On-track signs written as an absence ("you have no shortness of breath, sweating…")
    // would otherwise match the symptom itself, so only affirmative ones count.
    // Expected-course entries count as GREEN evidence too (most conditions have no
    // explicit on-track list); only used when nothing concerning matched.
    // ED pilot program: never on-track evidence from a sentence about getting worse.
    const reassuringSentences = sentences.filter((s) => !isWorseningSentence(s));
    const onTrack = conditions.flatMap((c) =>
      textMatches(
        reassuringSentences,
        [
          ...c.onTrackSigns,
          ...c.expectedCourse.summary,
          ...c.expectedCourse.timeline.map((s, i) => ({ id: `edkb:${c.id}:timeline:${i}`, text: s.expect, source: c.plainExplanation.source })),
        ].filter((s) => !/\b(no|not)\b/i.test(s.text)),
        'GREEN',
        'on_track'
      )
    );

    let tier: EdTier | 'UNCLEAR' = 'UNCLEAR';
    let confidence = 0;
    if (concerning.length) {
      tier = concerning.reduce<EdTier>((t, m) => higherTier(t, m.tier), 'YELLOW');
      const top = concerning.filter((m) => m.tier === tier);
      confidence = Math.max(...top.map((m) => (m.coverage >= 1 ? 0.9 : 0.6 + 0.3 * m.coverage)));
    } else if (onTrack.length) {
      tier = 'GREEN';
      confidence = Math.max(...onTrack.map((m) => 0.5 + 0.3 * m.coverage));
    }

    const r = applyRiskModifiers(tier, text, concerning, riskFactors);
    if (r.tier !== tier && confidence === 0) confidence = 0.6;
    tier = r.tier;
    const modifiersApplied = r.applied;
    return { tier, confidence, matches: [...concerning, ...onTrack], modifiersApplied, classifier: this.name };
  }
}

// ─── Composition ────────────────────────────────────────────────────────────

export const DEFAULT_TIER_CONFIDENCE_THRESHOLD = 0.75;

/**
 * Run `primary` (JEP or a model) in front of the lexical baseline. Primary
 * errors fall back to the baseline. Never returns a tier below a baseline RED
 * that came from a cross-cutting or 911-level term.
 */
export function combineTierClassifiers(
  primary: TierClassifier | null,
  baseline: TierClassifier = new KnowledgeBankTierClassifier(),
  threshold = DEFAULT_TIER_CONFIDENCE_THRESHOLD
): TierClassifier {
  return {
    name: primary ? `${primary.name}+${baseline.name}` : baseline.name,
    async classify(input) {
      const base = await baseline.classify(input);
      if (!primary) return base;
      let p: TierClassification;
      try {
        p = await primary.classify(input);
      } catch {
        return { ...base, classifier: `${baseline.name} (primary failed)` };
      }
      const hardRed = base.matches.some(
        (m) => m.tier === 'RED' && (m.kind === 'cross_cutting' || m.kind === 'emergency_trigger')
      );
      const tiers = (c: TierClassification): EdTier[] => (c.tier === 'UNCLEAR' ? [] : [c.tier]);
      let tier: EdTier | 'UNCLEAR';
      if (p.tier !== 'UNCLEAR' && p.confidence >= threshold) {
        tier = hardRed ? 'RED' : p.tier;
      } else {
        const all = [...tiers(p), ...tiers(base)];
        tier = all.length ? all.reduce(higherTier) : 'UNCLEAR';
      }
      return {
        tier,
        confidence: tier === p.tier ? p.confidence : base.confidence,
        matches: base.matches,
        modifiersApplied: [...base.modifiersApplied, ...p.modifiersApplied],
        classifier: `${primary.name}+${baseline.name}`,
      };
    },
  };
}

/**
 * What Heather should do with a tier — the action column of Brock's table.
 *
 * The knowledge-bank tier is a FLOOR, never a ceiling: the lexical matcher can
 * miss a RED said in plain words ("a little black patch", "way worse than it
 * looks"), and an eval run showed the model following a low tool tier over its
 * own read. So every non-RED result tells Heather to check the RED concepts
 * herself, and a higher tier always wins.
 */
export function tierInstruction(tier: EdTier | 'UNCLEAR', redConcepts: string[] = []): string {
  const redCheck = redConcepts.length
    ? ` FLOOR, NOT CEILING: this tier comes from matching words, and it can miss. If what they described fits ANY of these RED concepts, treat it as RED: ${redConcepts.join('; ')}. A higher tier always wins.`
    : ' FLOOR, NOT CEILING: this tier comes from matching words and can miss; if what they described sounds more serious, a higher tier always wins.';
  switch (tier) {
    case 'RED': {
      const red =
        'RED (emergent): tell them to call 9-1-1 now (or go to the nearest emergency department) and not to drive themselves — even if the symptom has stopped or they feel fine now; a RED episode that passed still needs emergency evaluation. If they are still in the emergency department, tell them to tell the ED staff right now instead. Call create_escalation with level "emergency" and promptType "ed-red-flag". Never offer a warm transfer at this tier. Do not return to the routine agenda.';
      // Polish round (R1 final misc, ED_WHERE_TO_GO): one place, 911 (WHERE TO GO's 911 rule).
      return isEdWhereToGoEnabled() ? red.replace(' (or go to the nearest emergency department)', '') : red;
    }
    case 'YELLOW': {
      const action = `tell them to call their doctor's office or clinic today, within the next few hours (help them find the number if they need it), and to call 9-1-1 if it gets worse; never say anyone will call or reach out to them. Call create_escalation with level "urgent" and promptType "ed-red-flag".${redCheck}`;
      // Polish round (R1 final misc, ED_WHERE_TO_GO): "same day" is not a place.
      // When WHERE TO GO resolves a place the tool result names it instead of
      // this line; this fallback keeps Brock's guide (their doctor or clinic
      // within hours), which ed-own-doctor.test.ts pins.
      return `${isEdWhereToGoEnabled() ? 'YELLOW (urgent)' : 'YELLOW (urgent, same day)'}: ${action}`;
    }
    case 'GREEN':
      return `GREEN (expected): reassure ONLY from the on-track / expected-course entries returned, cite nothing else, and confirm the next check-in. Still ask about the red flags for their condition if you have not this call.${redCheck}`;
    default:
      return `UNCLEAR: nothing in the knowledge bank matched these words. Ask the assessment questions below one at a time, then call assess_ed_symptom again with their answers.${redCheck}`;
  }
}

/** Short RED concept names for a set of conditions (for the floor-not-ceiling check). */
export function redConceptsFor(
  conditions: KbCondition[],
  global: KbGlobal,
  options: { chestOwnedIds?: ReadonlySet<string> } = {}
): string[] {
  // FEATURE_SYMPTOM_CHECK (dark): while the symptom check owns chest for this
  // cohort, the list honours exemptFor and leaves out the chest flags it owns.
  const owned = options.chestOwnedIds;
  if (owned) {
    const exempt = (f: { exemptFor?: string[] }) => Boolean(f.exemptFor?.length && conditions.length && conditions.every((c) => f.exemptFor!.includes(c.id)));
    const kept = [
      ...conditions.flatMap((c) =>
        c.redFlags.filter((f) => f.tier === 'RED' && !owned.has(f.id)).map((f) => f.concept.replace(/^(Asthma|COPD)-specific: /, ''))
      ),
      ...conditions.flatMap((c) => c.redFlags.filter((f) => !owned.has(f.id)).flatMap((f) => f.redPhrases ?? [])),
      ...global.crossCuttingRedFlags.filter((f) => !exempt(f) && !owned.has(f.id)).map((f) => f.concept),
    ];
    return [...new Set(kept)];
  }
  const names = [
    ...conditions.flatMap((c) => c.redFlags.filter((f) => f.tier === 'RED').map((f) => f.concept.replace(/^(Asthma|COPD)-specific: /, ''))),
    ...conditions.flatMap((c) => c.redFlags.flatMap((f) => f.redPhrases ?? [])),
    ...global.crossCuttingRedFlags.map((f) => f.concept),
  ];
  return [...new Set(names)];
}
