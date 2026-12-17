/**
 * Per-patient inputs for the ED knowledge bank: which enabled conditions apply,
 * which contextual risk modifiers are on the chart, and the patient's own
 * discharge instructions as citable entries.
 *
 * Pure except for the org lookup the caller does; `buildEdKnowledgePatientContext`
 * takes everything it needs as arguments so it can be unit-tested.
 */
import type { EdDischargeContext } from '../ed-discharge-protocol.draft';
import { dischargeEntriesFromText, type DischargeEntry, type PaperMedicineRef } from './grounded-answer';
import { enabledConditionsForOrg, resolveKbConditions, type EdKbConditionId } from './index';
import { buildPaperWarningEntries } from './paper-warnings';
import type { RiskFactorKey } from './tier-classifier';
import { isPaperFactsEnabled } from '../../../../../packages/triage/src/paper-facts/settings';
import {
  formatPaperLongDate,
  isPaperPoisonHelpContact,
  paperActionWord,
} from '../../../../../packages/triage/src/paper-facts/render';
import { FIXED_NUMBERS } from '../../../../../packages/triage/src/where-to-go/types';
import type {
  DischargePaperFacts,
  PaperFollowUp,
  PaperHelpContact,
} from '../../../../../packages/triage/src/paper-facts/types';

export interface EdKnowledgePatientContext {
  conditionIds: EdKbConditionId[];
  riskFactors: RiskFactorKey[];
  discharge: DischargeEntry[];
  /**
   * ED pilot program (F4, F13): the patient's own "go back to the emergency
   * department" lines from their papers (parsed warning symptoms + the lines
   * under a return heading). A symptom on this list is at least YELLOW.
   */
  paperWarnings?: DischargeEntry[];
  dischargeMedicationNames: string[];
  orgSlug: string | null;
  organizationId: string | null;
  /**
   * Paper facts (PLAN 3.8): every medicine line on the patient's own papers
   * (name, strength, other names, group), so a "should I stop X?" answer never
   * says "keep taking it" for a STOP line and reads each line when several
   * match. Set only when the papers apply and list at least one medicine.
   */
  paperMedicines?: PaperMedicineRef[];
}

const HELP_PURPOSE_TEXT: Record<PaperHelpContact['purpose'], string> = {
  questions: 'for questions, concerns or test results',
  hospital_main: 'main hospital number',
  patient_services: 'patient services',
  care_coordination: 'care coordination or social work',
  other: 'other',
};

function followUpEntryText(f: PaperFollowUp, today: string): string {
  const kind = f.kind === 'visit' ? 'follow-up visit' : 'referral';
  const parts = [
    f.title,
    f.provider && !(f.title ?? '').includes(f.provider) ? f.provider : undefined,
    f.department,
    f.place,
    f.address,
    f.date ? `${formatPaperLongDate(f.date, 'en')}${f.time ? ` at ${f.time}` : ''}` : f.time,
    f.window,
    f.reason ? `reason: ${f.reason}` : undefined,
  ].filter((part): part is string => typeof part === 'string' && part.trim().length > 0);
  const when = f.date && f.date < today ? ' This date has passed.' : f.date && f.date === today ? ' This is today.' : '';
  const phone = f.phone ? `Phone: ${f.phone}.` : 'The papers give no phone number for it.';
  return `Discharge papers, ${kind}: ${parts.join(', ')}.${when} ${phone}`;
}

/**
 * One entry per help contact. A poison center on the papers is never read out
 * (program invariant 2): one Poison Control entry with its fixed number stands
 * in for it.
 */
function helpEntries(facts: DischargePaperFacts): DischargeEntry[] {
  let poisonShown = false;
  return facts.helpContacts.flatMap((c, i) => {
    if (isPaperPoisonHelpContact(c)) {
      if (poisonShown) return [];
      poisonShown = true;
      return [{ id: `discharge:paper:help:${i}`, text: `Discharge papers, where to get help: Poison Control, ${FIXED_NUMBERS.poisonControl}.` }];
    }
    return [{ id: `discharge:paper:help:${i}`, text: `Discharge papers, where to get help, ${HELP_PURPOSE_TEXT[c.purpose]}: ${c.label}, ${c.phone}.` }];
  });
}

/**
 * One knowledge-bank discharge entry per paper medicine (with its action word
 * and other names), follow-up (with its phone), help contact and pharmacy, so a
 * query_patient_education answer never contradicts the papers. Values as stored.
 */
function paperFactsEntries(facts: DischargePaperFacts, today: string): DischargeEntry[] {
  return [
    ...facts.medications.map((m, i) => ({
      id: `discharge:paper:medication:${i}`,
      text: `Discharge papers, ${paperActionWord(m.action, 'en')}: ${[m.name, m.strength].filter(Boolean).join(' ')}${
        m.commonNames.length > 0 ? `, also called ${m.commonNames.join(' or ')}` : ''
      }.`,
    })),
    ...facts.followUps.map((f, i) => ({ id: `discharge:paper:follow-up:${i}`, text: followUpEntryText(f, today) })),
    ...helpEntries(facts),
    ...facts.pharmacies.map((p, i) => ({
      id: `discharge:paper:pharmacy:${i}`,
      text: `Discharge papers, pick up medicines at: ${[p.name, p.address].filter(Boolean).join(', ')}.${
        p.phone ? ` Phone: ${p.phone}.` : ''
      }${p.medications.length > 0 ? ` Medicines listed there: ${p.medications.join(', ')}.` : ''}`,
    })),
  ];
}

/**
 * Chart words → contextual modifier keys. Over-inclusive on purpose: a modifier
 * only ever lowers the escalation threshold, and only when the patient's words
 * also hit the modifier's cue.
 */
const RISK_TEXT: Array<[RegExp, RiskFactorKey]> = [
  [/chemo|\bhiv\b|transplant|immunosuppress|immunocompromis|chronic steroid|prednisone daily/i, 'immunocompromised'],
  [/\bpregnan/i, 'pregnancy'],
  [/heart failure|\bchf\b|\bcopd\b|diabet|chronic kidney|\bckd\b|dialysis/i, 'chronic_disease'],
  [/post-?op|recent surgery|surgery (on|last|this)|status post/i, 'recent_surgery'],
  [/intubat|\bicu\b|intensive care/i, 'prior_icu_intubation'],
];

export function deriveRiskFactors(input: { ageYears?: number; chartText: string }): RiskFactorKey[] {
  const out = new Set<RiskFactorKey>();
  if (typeof input.ageYears === 'number' && input.ageYears > 65) out.add('age_over_65');
  for (const [re, key] of RISK_TEXT) if (re.test(input.chartText)) out.add(key);
  return [...out];
}

export function buildEdKnowledgePatientContext(input: {
  edDiagnosis: string | null | undefined;
  context: EdDischargeContext;
  orgSlug: string | null;
  organizationId?: string | null;
  /**
   * The conditions this patient's site enables, when the caller already
   * resolved them (resolveEdKnowledgeSite, which applies
   * ED_KNOWLEDGE_DEFAULT_SITE). Omitted → the org's own list, as before.
   * `orgSlug` stays the patient's REAL org either way, so another site's
   * virtual-urgent-care link is never borrowed.
   */
  enabledConditions?: EdKbConditionId[];
  ageYears?: number;
  /** Free text from the chart (case context, PMH) for risk modifiers. */
  chartText: string;
  /** The provider's discharge-instruction text box, when uploaded. */
  dischargeInstructionsText?: string | null;
  /**
   * The chart's own diagnosis words (parsed discharge diagnoses, primary
   * diagnosis) — used to narrow "infection on antibiotics" to UTI / cellulitis /
   * pneumonia. NOT the whole chart: a past pneumonia in the history must not
   * pick the wrong condition.
   */
  diagnosisText?: string | null;
  /**
   * ED pilot (WS-D): the conditions the papers-first call plan read, used instead
   * of the keyed diagnosis (still filtered by the site's list). Omitted = as before.
   */
  conditionIds?: readonly string[];
}): EdKnowledgePatientContext | undefined {
  const enabled = input.enabledConditions ?? enabledConditionsForOrg(input.orgSlug);
  const conditionIds = input.conditionIds
    ? [...new Set(input.conditionIds)].filter((id): id is EdKbConditionId => (enabled as readonly string[]).includes(id))
    : resolveKbConditions({
        edDiagnosis: input.edDiagnosis,
        diagnosisText: [input.diagnosisText, input.context.dischargeDiagnosis].filter(Boolean).join(' '),
        enabled,
      });
  if (!conditionIds.length) return undefined;

  const c = input.context;
  const discharge: DischargeEntry[] = [
    ...(c.medications ?? []).map((m, i) => ({ id: `discharge:medication:${i}`, text: `Discharge medication: ${m}` })),
    ...(c.warningSymptoms ?? []).map((w, i) => ({ id: `discharge:warning:${i}`, text: `Return to the ED if: ${w}` })),
    ...(c.followUpAppointment
      ? [
          {
            id: 'discharge:follow-up:0',
            text: `Follow-up appointment: ${[c.followUpAppointment.type, c.followUpAppointment.provider, c.followUpAppointment.date, c.followUpAppointment.location]
              .filter(Boolean)
              .join(', ')}`,
          },
        ]
      : []),
    ...(c.workupSummary ? dischargeEntriesFromText(c.workupSummary, 'discharge:workup') : []),
    ...(input.dischargeInstructionsText && input.dischargeInstructionsText !== c.workupSummary
      ? dischargeEntriesFromText(input.dischargeInstructionsText, 'discharge:instructions')
      : []),
  ];

  // Paper facts: only with the switch on (checked again here) and facts on the
  // context; without them the entries and the object are exactly as before.
  const papers = c.paperFacts && isPaperFactsEnabled() ? c.paperFacts : null;
  if (papers) discharge.push(...paperFactsEntries(papers.facts, papers.today));
  const paperMedicines: PaperMedicineRef[] = papers
    ? papers.facts.medications.map((m) => ({
        name: m.name,
        ...(m.strength ? { strength: m.strength } : {}),
        otherNames: [...m.commonNames],
        action: m.action,
      }))
    : [];

  return {
    conditionIds,
    riskFactors: deriveRiskFactors({ ageYears: input.ageYears, chartText: input.chartText }),
    discharge,
    paperWarnings: buildPaperWarningEntries({
      warningSymptoms: c.warningSymptoms,
      instructionTexts: [input.dischargeInstructionsText, c.workupSummary],
    }),
    dischargeMedicationNames: c.medications ?? [],
    orgSlug: input.orgSlug,
    organizationId: input.organizationId ?? null,
    ...(paperMedicines.length > 0 ? { paperMedicines } : {}),
  };
}
