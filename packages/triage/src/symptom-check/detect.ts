/**
 * detectSymptomMentions: hear a checked symptom in one patient turn, and find
 * the floor (an immediate-911 sign) first. Pure; today's nets are injected.
 *
 * Checked families: chest on every lane; breathing and heartbeat on non-ED
 * lanes only (ED lanes keep today's behaviour for those in v1, D16).
 *
 * A mention counts when it is about the patient (a caregiver's report counts;
 * "my neighbor had chest pain" does not), not negated (per clause, only when a
 * negation word governs it), not hypothetical, not a teach-back recitation and
 * not plainly old history. When unsure, it is a mention.
 *
 * The floor has three parts:
 *   (a) today's nets (the rubric listener and the regex safety net, injected
 *       as floorNets), run on the words with the checked mentions removed, so
 *       every emergency they catch today that is not a bare checked mention
 *       still counts ("chest pain and I passed out": the fainting);
 *   (b) the chest check's floor rows, only when the turn mentions the chest
 *       or a chest check is open or recently decided (contextFamilies): they
 *       are chest-conditional ("dizzy" alone is not a floor sign);
 *   (c) each family's own floor rows (breathing STEP 0, the heartbeat RED
 *       signs), also conditional on that family, except rows marked
 *       standalone (struggling to breathe, blue lips, throat swelling).
 * Mentions ruled not about the patient are never removed before the nets run,
 * so today's behaviour applies to them.
 */
import {
  affirmedIn,
  anyMatch,
  clausesWithOffsets,
  isAboutSomeoneElse,
  isHypotheticalBefore,
  isOldHistory,
  isRecitationClause,
  isThirdPersonReport,
  isWarningSignRecitationTurn,
  mentionsEmergencyServices,
  negationGoverns,
  otherClauseAsserts,
} from './text';
import type { Bilingual, SymptomCheckConfig, SymptomFamily, SymptomLane } from './types';
import { UNIVERSAL_911_WHY, universal911Sign } from './universal-911';
import { SYMPTOM_FAMILIES } from './types';

export interface FloorNetHit {
  promptType: string;
  level: string;
  reason?: string;
}

export interface NamedFloorNet {
  name: string;
  run: (text: string) => FloorNetHit | null;
}

export interface DetectOptions {
  lane: SymptomLane;
  /** Heather's previous turn (the warning-sign question rule). */
  previousAssistantTurn?: string | null;
  /** Families with a check open, or decided within absorbHours: their conditional floor rows apply. */
  contextFamilies?: readonly SymptomFamily[];
  /** Today's nets (rubric listener, regex safety net); see floor-nets.ts. */
  floorNets?: readonly NamedFloorNet[];
  /**
   * Also remove teach-back recitation clauses before today's nets run. Off by
   * default: the text path's recitation guard removes pages today's rubric
   * makes, so it ships behind its own switch (program decision W0-4).
   */
  recitationSuppressesNets?: boolean;
}

export type ExclusionReason = 'someone_else' | 'negated' | 'recitation' | 'hypothetical' | 'history';

export interface SymptomMention {
  family: SymptomFamily;
  /** Counted only because a check of this family is open or recent ("it still hurts a bit"). */
  contextual?: boolean;
  /** The matched words. */
  text: string;
  clause: string;
  start: number;
  end: number;
  /** "my husband has chest pain": a caregiver's report on the patient's line. */
  thirdPerson: boolean;
}

export interface ExcludedMention {
  family: SymptomFamily;
  reason: ExclusionReason;
  text: string;
  clause: string;
}

export interface FloorHit {
  source: 'net' | SymptomFamily;
  id: string;
  family: SymptomFamily | null;
  promptType?: string;
  level?: string;
  /** The family floor row's own why line (none for today's nets). */
  why: Bilingual | null;
}

export interface DetectResult {
  /** The floor sign that decides (today's nets first), or null. */
  floor: FloorHit | null;
  floors: FloorHit[];
  mentions: SymptomMention[];
  excluded: ExcludedMention[];
  /** Families with at least one counted mention, in order. */
  families: SymptomFamily[];
  /** Some symptom words in the turn were a teach-back recitation. */
  recitation: boolean;
  /** The words today's nets read (counted mentions removed). */
  scrubbed: string;
}

export function familiesCheckedOn(config: SymptomCheckConfig, lane: SymptomLane): SymptomFamily[] {
  return SYMPTOM_FAMILIES.filter((f) => config.families[f].lanes.includes(lane));
}

function globalOf(pattern: RegExp): RegExp {
  return new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
}

function mask(value: string, patterns: readonly RegExp[]): string {
  return patterns.reduce((out, p) => out.replace(globalOf(p), (m) => ' '.repeat(m.length)), value);
}

export function detectSymptomMentions(config: SymptomCheckConfig, text: string, options: DetectOptions): DetectResult {
  const rules = config.text;
  const checked = familiesCheckedOn(config, options.lane);
  const clauses = clausesWithOffsets(text);
  const clauseTexts = clauses.map((c) => c.text);
  const anchored = mentionsEmergencyServices(text);
  const turnRecites = isWarningSignRecitationTurn(rules, text, options.previousAssistantTurn);
  const symptomPatterns = checked.flatMap((f) => [...config.families[f].mention, ...config.families[f].floor.flatMap((r) => r.patterns)]);

  const mentions: SymptomMention[] = [];
  const excluded: ExcludedMention[] = [];
  const recitationClauses = new Set<string>();
  const otherPersonClauses = new Set<string>();

  for (const clause of clauses) {
    const recitesClause =
      turnRecites ||
      (isRecitationClause(clause.text, anchored, symptomPatterns) && !otherClauseAsserts(clauseTexts, clause.text));
    if (recitesClause) recitationClauses.add(clause.text);
    if (isAboutSomeoneElse(rules, clause.text)) otherPersonClauses.add(clause.text);
    for (const familyId of checked) {
      const family = config.families[familyId];
      const masked = mask(clause.text, family.mentionExclusions);
      let recorded = false;
      for (const pattern of family.mention) {
        for (const match of masked.matchAll(globalOf(pattern))) {
          if (recorded) break;
          const at = match.index ?? 0;
          const words = clause.text.slice(at, at + match[0].length);
          let reason: ExclusionReason | null = null;
          if (otherPersonClauses.has(clause.text)) reason = 'someone_else';
          else if (negationGoverns(clause.text.slice(0, at))) reason = 'negated';
          else if (recitesClause) reason = 'recitation';
          else if (isHypotheticalBefore(clause.text, at) && !otherClauseAsserts(clauseTexts, clause.text)) reason = 'hypothetical';
          else if (isOldHistory(rules, clause.text, text)) reason = 'history';
          if (reason) {
            if (!excluded.some((e) => e.family === familyId && e.clause === clause.text && e.text === words)) {
              excluded.push({ family: familyId, reason, text: words, clause: clause.text });
            }
            continue;
          }
          mentions.push({
            family: familyId,
            text: words,
            clause: clause.text,
            start: clause.start + at,
            end: clause.start + at + match[0].length,
            thirdPerson: isThirdPersonReport(clause.text),
          });
          recorded = true;
        }
        if (recorded) break;
      }
    }
  }

  // Inside an open or recent check, "it still hurts a bit" is about that check
  // (no other body part named, and not a denial, a hypothetical or someone else's).
  for (const familyId of options.contextFamilies ?? []) {
    if (!checked.includes(familyId) || mentions.some((m) => m.family === familyId)) continue;
    const family = config.families[familyId];
    if (!family.contextMention.length) continue;
    for (const clause of clauses) {
      if (recitationClauses.has(clause.text) || otherPersonClauses.has(clause.text)) continue;
      if (anyMatch(rules.otherBodyParts, clause.text)) continue;
      if (!affirmedIn(clause.text, family.contextMention)) continue;
      mentions.push({ family: familyId, contextual: true, text: clause.text, clause: clause.text, start: clause.start, end: clause.start, thirdPerson: isThirdPersonReport(clause.text) });
      break;
    }
  }

  const families = checked.filter((f) => mentions.some((m) => m.family === f));
  const present = new Set<SymptomFamily>([...families, ...(options.contextFamilies ?? [])]);
  const skip = new Set<string>([...recitationClauses, ...otherPersonClauses]);

  // (b) and (c): the family floor rows.
  const floors: FloorHit[] = [];
  for (const familyId of checked) {
    const family = config.families[familyId];
    for (const row of family.floor) {
      if (!row.standalone && !present.has(familyId)) continue;
      if (affirmedIn(text, row.patterns, skip)) {
        floors.push({
          source: familyId,
          id: `${familyId}:${row.id}`,
          family: familyId,
          promptType: family.promptTypes[options.lane]?.red,
          level: 'emergency',
          why: row.why,
        });
      }
    }
  }

  // (a): today's nets on the words with the counted mentions removed.
  let scrubbed = text;
  const blank = (start: number, end: number) => {
    scrubbed = scrubbed.slice(0, start) + ' '.repeat(end - start) + scrubbed.slice(end);
  };
  for (const m of mentions) blank(m.start, m.end);
  if (options.recitationSuppressesNets) {
    for (const c of clauses) if (recitationClauses.has(c.text)) blank(c.start, c.end);
  }
  const netHits: FloorHit[] = [];
  for (const net of options.floorNets ?? []) {
    const hit = net.run(scrubbed);
    if (hit && hit.level === 'emergency') {
      netHits.push({ source: 'net', id: `${net.name}:${hit.promptType}`, family: null, promptType: hit.promptType, level: hit.level, why: null });
    }
  }

  // R1 WSE-F1: a universal 911 sign (stroke, self-harm, an overdose, blue lips,
  // a low oxygen reading, ...) is RED at once whatever else is said; never read
  // in a recited, hypothetical or someone else's clause.
  let universalText = text;
  for (const c of clauses) {
    if (recitationClauses.has(c.text) || otherPersonClauses.has(c.text)) {
      universalText = universalText.slice(0, c.start) + ' '.repeat(c.end - c.start) + universalText.slice(c.end);
    }
  }
  const universal = universal911Sign(universalText, { breathingChecked: checked.includes('breathing') });
  const universalHits: FloorHit[] = [];
  if (universal) {
    const familyFirst = families[0] ?? (options.contextFamilies ?? [])[0];
    // Last: today's nets and the family's own floor rows name the page and the why when they fire too.
    universalHits.push({
      source: 'net',
      id: `universal:${universal.id}`,
      family: null,
      promptType: (familyFirst ? config.families[familyFirst].promptTypes[options.lane]?.red : undefined) ?? (options.lane === 'ed' ? 'ed-red-flag' : 'chest-pain-syncope'),
      level: 'emergency',
      why: UNIVERSAL_911_WHY,
    });
  }

  const all = [...netHits, ...floors, ...universalHits];
  return {
    floor: all[0] ?? null,
    floors: all,
    mentions,
    excluded,
    families,
    recitation: turnRecites || excluded.some((e) => e.reason === 'recitation'),
    scrubbed,
  };
}
