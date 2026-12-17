/**
 * Brock Daniels' knowledge bank as the triage decision's urgency lists
 * (Nov 26, 2026; Purnjay: "Heather should be following Brock's knowledge
 * bank"). RED items may carry a 911 decision; YELLOW items mean "be seen
 * today". Built from the bank Heather already answers from
 * (clinical/ed_knowledge_bank.v1.json): the patient's conditions, plus the
 * cross-condition items.
 *
 * One cross-condition item is left out for a patient discharged FOR chest
 * pain: "Chest pain or pressure". Brock's own chest pain section is the more
 * specific rule for them (recurrent, worsening, spreading, with breathlessness
 * or sweating); the general item would let any mention of the pain they were
 * sent home with become a 911 again.
 *
 * Pure: the bank is passed in.
 */
import type { TriageSign } from '../../../../../packages/triage/src/triage-decision/types';
import { getKbConditions, type EdKnowledgeBank } from '../ed-knowledge';

type BankFlag = { id: string; concept: string; patientPhrases?: string[]; tier: string };

const CHEST_PAIN_CONDITION = 'low_risk_chest_pain';
const GENERAL_CHEST_PAIN_ITEM = /^chest pain or pressure$/i;

function sign(flag: BankFlag): TriageSign {
  const phrases = (flag.patientPhrases ?? []).filter(Boolean).join('; ');
  return { id: flag.id, text: `${flag.concept}${phrases ? `: ${phrases}` : ''}`.replace(/\s+/g, ' ').slice(0, 600) };
}

export function brockFlagsFor(bank: EdKnowledgeBank, conditionIds: readonly string[]): { red: TriageSign[]; yellow: TriageSign[] } {
  const conditions = getKbConditions(bank, [...conditionIds] as never);
  const red: TriageSign[] = [];
  const yellow: TriageSign[] = [];
  const seen = new Set<string>();
  const add = (flag: BankFlag) => {
    if (!flag?.id || seen.has(flag.id)) return;
    seen.add(flag.id);
    if (flag.tier === 'RED') red.push(sign(flag));
    else if (flag.tier === 'YELLOW') yellow.push(sign(flag));
  };
  for (const condition of conditions) for (const flag of (condition as { redFlags?: BankFlag[] }).redFlags ?? []) add(flag);
  const chestPainPatient = conditions.some((c) => (c as { id: string }).id === CHEST_PAIN_CONDITION);
  const crossCutting = ((bank as { global?: { crossCuttingRedFlags?: BankFlag[] } }).global?.crossCuttingRedFlags ?? []) as BankFlag[];
  for (const flag of crossCutting) {
    if (chestPainPatient && GENERAL_CHEST_PAIN_ITEM.test(flag.concept.trim())) continue;
    add(flag);
  }
  return { red, yellow };
}
