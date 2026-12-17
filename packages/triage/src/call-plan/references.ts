/**
 * Papers-first call plan (WS-D): one flat index over the three references a plan
 * may cite with a source id (safety invariant 3): Brock's knowledge bank, the
 * medication reference and the where-to-go table. Pure: the caller loads the
 * files (the existing loaders) and passes them in.
 */
import type {
  EdKnowledgeBank,
  EdMedicationReference,
  KbText,
} from '../../../../apps/api/src/lib/ed-knowledge/types';
import type { WhereToGoConfig } from '../where-to-go/types';
import type {
  CallPlanKbEntry,
  CallPlanKbSection,
  CallPlanMedicineRef,
  CallPlanReferenceIndex,
  CallPlanTableEntry,
} from './inputs';

export interface CallPlanReferenceSources {
  bank?: Pick<EdKnowledgeBank, 'conditions' | 'global' | 'version'> | null;
  medicines?: Pick<EdMedicationReference, 'medications' | 'version'> | null;
  whereToGo?: WhereToGoConfig | null;
  /** Rows of clinical/ed_medication_limits.v1.json (WS-F), when it is loaded: id and the names it covers. */
  limits?: ReadonlyArray<{ id: string; names: readonly string[] }>;
}

function addTexts(
  out: Map<string, CallPlanKbEntry>,
  list: readonly KbText[] | undefined,
  conditionId: string | null,
  section: CallPlanKbSection
): void {
  for (const t of list ?? []) {
    if (t && typeof t.id === 'string' && typeof t.text === 'string') {
      out.set(t.id, { id: t.id, text: t.text, conditionId, section });
    }
  }
}

function kbIndex(bank: CallPlanReferenceSources['bank']): Map<string, CallPlanKbEntry> {
  const out = new Map<string, CallPlanKbEntry>();
  if (!bank) return out;
  for (const c of bank.conditions ?? []) {
    addTexts(out, c.plainExplanation ? [c.plainExplanation] : [], c.id, 'explanation');
    addTexts(out, c.expectedCourse?.summary, c.id, 'expected');
    addTexts(out, c.onTrackSigns, c.id, 'on_track');
    addTexts(out, c.concerningSigns, c.id, 'concerning');
    addTexts(out, c.returnPrecautions, c.id, 'return_precaution');
    addTexts(out, c.homeCareActions, c.id, 'home_care');
    addTexts(out, c.emergencyTriggers, c.id, 'emergency');
    addTexts(out, c.reassuringButNotExclusionary, c.id, 'reassuring');
    addTexts(out, c.riskContexts, c.id, 'risk');
    addTexts(out, c.calibrationNotes, c.id, 'calibration');
    addTexts(out, c.assessmentQuestions, c.id, 'assessment');
    for (const f of c.redFlags ?? []) {
      // A red flag's words are its concept plus what a patient might say.
      const text = [f.concept, ...(f.patientPhrases ?? [])].filter(Boolean).join('; ');
      out.set(f.id, { id: f.id, text, conditionId: c.id, section: 'red_flag', tier: f.tier });
    }
  }
  const g = bank.global;
  if (g) {
    addTexts(out, g.call911AnyCondition, null, 'call_911');
    addTexts(out, g.universalFollowUpGuidance, null, 'follow_up');
    addTexts(out, g.universalMedicationAdvice, null, 'medication_advice');
    addTexts(out, g.medicationAgentRules, null, 'medication_rule');
    for (const f of g.crossCuttingRedFlags ?? []) {
      const text = [f.concept, ...(f.patientPhrases ?? [])].filter(Boolean).join('; ');
      out.set(f.id, { id: f.id, text, conditionId: null, section: 'cross_cutting', tier: f.tier });
    }
  }
  return out;
}

function tableIndex(table: WhereToGoConfig | null | undefined): Map<string, CallPlanTableEntry> {
  const out = new Map<string, CallPlanTableEntry>();
  if (!table) return out;
  for (const row of table.rows ?? []) {
    const id = row.conditionId;
    for (const s of row.er?.keySigns ?? []) {
      out.set(`${id}:${s.id}`, { ref: `${id}:${s.id}`, conditionId: id, column: 'er_key', text: s.text, call911: Boolean(s.call911 || row.er.actionIs911) });
    }
    for (const s of row.er?.otherSigns ?? []) {
      out.set(`${id}:${s.id}`, { ref: `${id}:${s.id}`, conditionId: id, column: 'er_other', text: s.text, call911: Boolean(s.call911 || row.er.actionIs911) });
    }
    for (const e of row.edFollowUpOffice ?? []) {
      out.set(`${id}:${e.id}`, { ref: `${id}:${e.id}`, conditionId: id, column: 'ed_follow_up_office', text: e.text, call911: false, whenClosed: e.whenClosed });
    }
    for (const e of row.regularDoctor ?? []) {
      out.set(`${id}:${e.id}`, { ref: `${id}:${e.id}`, conditionId: id, column: 'regular_doctor', text: e.text, call911: false });
    }
    for (const e of row.expected ?? []) {
      out.set(`${id}:${e.id}`, { ref: `${id}:${e.id}`, conditionId: id, column: 'expected', text: e.text, call911: false });
    }
  }
  return out;
}

export function buildCallPlanReferenceIndex(sources: CallPlanReferenceSources): CallPlanReferenceIndex {
  const medicines: CallPlanMedicineRef[] = (sources.medicines?.medications ?? []).map((m) => ({
    id: m.id,
    generics: [...(m.generics ?? [])],
    brands: [...(m.brands ?? [])],
    displayName: m.displayName,
    conditions: [...(m.conditions ?? [])],
    indication: m.indication ?? '',
    howToTake: m.howToTake ?? '',
    commonAdultDosage: m.commonAdultDosage ?? '',
  }));
  const table = sources.whereToGo ?? null;
  return {
    kb: kbIndex(sources.bank),
    medicines,
    medicineById: new Map(medicines.map((m) => [m.id, m])),
    table,
    tableEntries: tableIndex(table),
    limitsIds: new Set((sources.limits ?? []).map((l) => l.id)),
    limitsByName: new Map((sources.limits ?? []).flatMap((l) => l.names.map((n) => [n.trim().toLowerCase(), l.id] as const))),
    versions: {
      ...(sources.bank?.version ? { kb: sources.bank.version } : {}),
      ...(sources.medicines?.version ? { medicines: sources.medicines.version } : {}),
      ...(table ? { table: `${table.schema}.v${table.version}` } : {}),
    },
  };
}
