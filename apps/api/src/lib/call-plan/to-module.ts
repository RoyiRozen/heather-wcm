/**
 * Papers-first call plan (WS-D): a validated plan as an `EdDiagnosisModule`
 * (PLAN 6.4.6), built the way `buildGenericEdModuleFromDischarge` builds the
 * document module, so phase 2 only passes it as `genericModule` to the existing
 * `buildDiagnosisModuleBlock`. That keeps every rule the block carries (the RIGHT
 * NOW rules in the ED, the at-home escalation rules, the chest-check note, the
 * transfer offer). Pure.
 *
 * Floors (safety invariant 1): the plan never makes a sign less urgent than
 * today's keyed module for the same family. When the plan's condition is one of
 * the three study families, that module's emergent and urgent red flags are kept
 * as they are and the plan's signs are added beside them (its expected-course
 * list is not: that list only ever lowers urgency). A plan with no family
 * (a headache paper) has no keyed floor; its emergent tier carries Brock's
 * "call 911 for any condition" list from the knowledge bank, and the module is
 * never built with an empty emergent tier (returns null, like the generic builder).
 *
 * No diagnosis the papers do not name: the label and the framing use the papers'
 * own words; a family read only from a signal (an antibiotic, a negative CT) uses
 * neutral wording.
 */
import {
  getEdDiagnosisModule,
  type EdDiagnosisModule,
  type RedFlag,
  type TeachBackItem,
} from '../ed-diagnosis-modules';
import { TEACH_BACK_V3_QUESTIONS } from '../teach-back-v3/types';
import type {
  CallPlan,
  CallPlanProvenance,
  CallPlanSign,
} from '../../../../../packages/triage/src/call-plan/types';
import type { CallPlanReferenceIndex } from '../../../../../packages/triage/src/call-plan/inputs';
import {
  HOME_MEDICINES_IN_ED_ADDITION,
  NAVIGATOR_LINE,
  clinicReferralLine,
  pcpFollowUpLineFor,
} from '../../../../../packages/triage/src/call-plan/lines';
import {
  conditionFamilyOf,
  conditionNamedOnPapers,
  contentWords,
  keyedKeyForFamily,
  namesAntibiotic,
  wordShare,
  type CallPlanConditionFamily,
} from '../../../../../packages/triage/src/call-plan/words';
import type { LocalizedText } from '../../../../../packages/triage/src/where-to-go/types';
import { keysMatchText } from '../../../../../packages/triage/src/where-to-go/match';
import type { TeachBackTopic } from '../teach-back-v2/topics';
import { loadCallPlanReferences } from './references-loader';

export interface CallPlanModuleOptions {
  references: CallPlanReferenceIndex;
}

type Lang = 'en' | 'es';

/** The text of a plan item in each language: the table's own Spanish when it came from the table. */
function localized(refs: CallPlanReferenceIndex, text: string, prov: CallPlanProvenance): LocalizedText {
  if (prov.kind === 'where_to_go' && prov.ref) {
    const entry = refs.tableEntries.get(prov.ref);
    if (entry) return { en: text, es: entry.text.es };
  }
  // Paper and bank text are English sources; both slots mirror them, like the generic module.
  return { en: text, es: text };
}

function sameSign(a: string, b: string): boolean {
  const wa = contentWords(a);
  const wb = contentWords(b);
  if (wa.length === 0 || wb.length === 0) return false;
  return wordShare(wa, wb) >= 0.75 || wordShare(wb, wa) >= 0.75;
}

/*
 * The where-to-go matcher's split of a sign into its parts (packages/triage/src/
 * where-to-go/lines.ts `parts()`: commas, semicolons and "or", leading filler
 * words dropped). A local copy until WS-B exports one; the lead unifies them at
 * merge (R3 F-01).
 */
const SIGN_PART_SPLIT = /[,;]|\bor\b/;
const SIGN_PART_LEAD = /^\s*(?:especially|including|with|any|a|an|the|new|or)\s+/i;

function signParts(text: string): string[] {
  return text
    .split(SIGN_PART_SPLIT)
    .map((part) => part.replace(/\([^)]*\)/g, ' ').replace(SIGN_PART_LEAD, '').trim())
    .filter((part) => /[a-z]{3,}/i.test(part));
}

/**
 * R3 F-01 (P0): ANY part of the sign is on the where-to-go table's universal 911
 * list ("Weakness, numbness, trouble speaking, or trouble seeing" carries a
 * stroke sign). One matching part marks the whole sign: over-triage is the safe
 * direction (the lead's decision).
 */
export function matchesUniversal911(text: string, refs: Pick<CallPlanReferenceIndex, 'table'>): boolean {
  const list = refs.table?.universal911 ?? [];
  if (list.length === 0) return false;
  return signParts(text).some((part) => list.some((u) => keysMatchText(u.keys, part)));
}

/**
 * A plan sign that means 911: the plan's action is 911 (chest pain), a table 911
 * sign, a bank 911 or RED entry, a paper line that says 911, or any part of it on
 * the universal 911 list (F-01).
 */
export function is911(plan: CallPlan, sign: CallPlanSign, refs: CallPlanReferenceIndex): boolean {
  if (plan.warningSigns.er.actionIs911) return true;
  if (matchesUniversal911(sign.text, refs)) return true;
  const p = sign.provenance;
  if (p.kind === 'where_to_go' && p.ref) return Boolean(refs.tableEntries.get(p.ref)?.call911);
  if (p.kind === 'kb' && p.ref) {
    const e = refs.kb.get(p.ref);
    return Boolean(e && (e.section === 'call_911' || e.section === 'emergency' || e.tier === 'RED'));
  }
  return /\b(911|9-1-1)\b/.test(sign.text) || /\b(911|9-1-1)\b/.test(p.quote ?? '');
}

/** Brock's "call 911 for any condition" list (knowledge bank, global). */
function universal911(refs: CallPlanReferenceIndex): RedFlag[] {
  return [...refs.kb.values()]
    .filter((e) => e.section === 'call_911')
    .map((e, i) => ({ key: `plan_any_911_${i + 1}`, en: e.text, es: e.text }));
}

function addFlags(target: RedFlag[], flags: RedFlag[], against: RedFlag[] = []): void {
  for (const f of flags) {
    if ([...target, ...against].some((x) => x.key === f.key || sameSign(x.en, f.en))) continue;
    target.push(f);
  }
}

function joinNames(names: string[], lang: Lang): string {
  if (names.length <= 1) return names.join('');
  const and = lang === 'es' ? ' y ' : ' and ';
  return `${names.slice(0, -1).join(', ')}${and}${names[names.length - 1]}`;
}

const L1: LocalizedText = {
  en: "The tests today ruled out the dangerous causes we look for. That's good news, but it doesn't mean nothing is wrong, and it doesn't mean the pain isn't real.",
  es: 'Las pruebas de hoy descartaron las causas peligrosas que buscamos. Es una buena noticia, pero no significa que no pase nada, ni que el dolor no sea real.',
};
/**
 * A plan with no family whose papers rule something out (a headache paper).
 * R3 N-16: such papers may have had no test at all ("Your exam was normal. No
 * scan was needed today."), so the exam comes first and the tests are "any".
 */
const L1_SHORT: LocalizedText = {
  en: "The exam and any tests today ruled out the dangerous causes we look for. That's good news, but it doesn't mean nothing is wrong.",
  es: 'El examen y las pruebas que le hicieron hoy, si las hubo, descartaron las causas peligrosas que buscamos. Es una buena noticia, pero no significa que no pase nada.',
};
const PAPERS_FRAMING: LocalizedText = {
  en: 'Your discharge paperwork explains what the emergency team found and what they want you to watch for at home. I will stay with what is written there.',
  es: 'Sus documentos de alta explican lo que encontró el equipo de emergencias y qué debe vigilar en casa. Me limitaré a lo que está escrito allí.',
};
// R3 N-16: "the exam and any tests" (a headache paper may have had an exam and no test).
const SNAPSHOT_MISCONCEPTION: LocalizedText = {
  en: 'This patient may believe a normal emergency workup means nothing is wrong and there is no reason to come back. Correct it warmly: the exam and any tests today are a snapshot of today, not a guarantee, and coming back when something changes is the right thing to do.',
  es: 'Este paciente puede creer que una evaluación de emergencia normal significa que no pasa nada y que no hay razón para regresar. Corríjalo con calidez: el examen y las pruebas de hoy, si las hubo, son una foto de hoy, no una garantía, y regresar cuando algo cambia es lo correcto.',
};
const ANTIBIOTIC_MISCONCEPTION: LocalizedText = {
  en: 'This patient may stop the antibiotic once they feel better. Correct it warmly: feeling better does not mean the treatment is done, so they take every dose on their papers.',
  es: 'Este paciente puede dejar el antibiótico cuando se sienta mejor. Corríjalo con calidez: sentirse mejor no significa que el tratamiento terminó, así que debe tomar todas las dosis de sus papeles.',
};
const GENERIC_KEY_QUESTION: LocalizedText = {
  en: 'Since you left the emergency department, have you had any of the warning signs listed in your discharge paperwork?',
  es: 'Desde que salió de emergencias, ¿ha tenido alguna de las señales de advertencia que aparecen en sus documentos de alta?',
};
const GENERIC_IN_ED_KEY_POINT: LocalizedText = {
  en: "Before you go, let's make sure you know the warning signs in your discharge paperwork, and what to do if one shows up once you're home.",
  es: 'Antes de irse, asegurémonos de que conoce las señales de advertencia de sus documentos de alta, y qué hacer si aparece alguna cuando esté en casa.',
};

function framing(plan: CallPlan, family: CallPlanConditionFamily, refs: CallPlanReferenceIndex, lang: Lang): string {
  const named = conditionNamedOnPapers(plan.condition);
  if (family === 'abdominal' || family === 'chest') return L1[lang];
  if (family === 'infection') {
    const parts: string[] = [];
    if (named) parts.push(lang === 'es' ? `Sus papeles dicen: ${plan.condition.label}.` : `Your paperwork says: ${plan.condition.label}.`);
    const required = plan.medicines.filter((m) => m.kind === 'required').map((m) => m.name);
    if (required.length > 0) {
      parts.push(
        lang === 'es'
          ? `El tratamiento en sus papeles es ${joinNames(required, lang)}.`
          : `The treatment on your papers is ${joinNames(required, lang)}.`
      );
    }
    // When they should feel better: the bank's own expected-course line for this one condition (English source).
    if (plan.condition.kbConditionIds.length === 1 && lang === 'en') {
      const expected = [...refs.kb.values()].find(
        (e) => e.section === 'expected' && e.conditionId === plan.condition.kbConditionIds[0]
      );
      // The bank's text without long dashes (house rule for new lines): a range
      // ("24-48 hours" with a long dash) reads "24 to 48", any other dash a comma.
      if (expected) parts.push(withoutLongDashes(expected.text));
    }
    return parts.length > 0 ? parts.join(' ') : PAPERS_FRAMING[lang];
  }
  if (plan.visit.ruledOut.length > 0) return L1_SHORT[lang];
  return PAPERS_FRAMING[lang];
}

/** "24 to 48 hours" for a long-dash range; any other long dash becomes a comma. */
export function withoutLongDashes(text: string): string {
  return text.replace(/(\d)\s*[\u2013\u2014]\s*(\d)/g, '$1 to $2').replace(/\s*[\u2013\u2014]\s*/g, ', ');
}

/** A line that ends a sentence. */
function asSentence(text: string): string {
  const t = text.trim();
  return /[.!?]["')]?$/.test(t) ? t : `${t}.`;
}

/** A key point as the teach-back block lists it (joined with "; "): no closing period. */
function asPoint(text: string): string {
  return text.trim().replace(/\.+$/, '');
}

function followUpGuidance(plan: CallPlan, lang: Lang): string {
  const lines: string[] = [];
  for (const a of plan.followUp.appointments) {
    const details = [a.with, a.date, a.time, a.place, a.phone].filter(Boolean).join(', ');
    if (details) lines.push(lang === 'es' ? `Sus papeles indican esta cita de seguimiento: ${details}.` : `Your papers list this follow-up visit: ${details}.`);
  }
  if (plan.followUp.pcp.when) {
    lines.push(
      lang === 'es'
        ? asSentence(`Cuándo ver a su médico de cabecera, según sus papeles: ${plan.followUp.pcp.when}`)
        : asSentence(`When to see their primary care doctor, from the papers: ${plan.followUp.pcp.when}`)
    );
  }
  // R3 F-27: L7 only when the papers list another visit; their own primary care line otherwise.
  const pcpLine = pcpFollowUpLineFor(plan, lang);
  if (pcpLine) lines.push(pcpLine);
  if (plan.followUp.referrals.some((r) => r.kind === 'patient_navigator')) lines.push(NAVIGATOR_LINE[lang]);
  for (const r of plan.followUp.referrals.filter((x) => x.kind === 'clinic')) {
    const clinic = r.specialty ?? (lang === 'es' ? 'la clínica' : 'the clinic');
    lines.push(clinicReferralLine(clinic, r.phone, lang));
  }
  lines.push(
    lang === 'es'
      ? `Si preguntan por sus medicinas de siempre: "${plan.homeMedicinesNote.es}" En emergencias puede añadir: "${HOME_MEDICINES_IN_ED_ADDITION.es}"`
      : `If they ask about their usual home medicines: "${plan.homeMedicinesNote.en}" In the emergency department you may add: "${HOME_MEDICINES_IN_ED_ADDITION.en}"`
  );
  return lines.join(' ');
}

const TOPIC_PHASE: Record<TeachBackTopic, TeachBackItem['phase']> = {
  DIAGNOSIS_AND_UNCERTAINTY: 'assessment',
  PENDING_RESULTS: 'assessment',
  MEDICATIONS_START: 'behavioral',
  MEDICATIONS_CHANGE_STOP: 'behavioral',
  HOME_CARE: 'behavioral',
  FOLLOW_UP_APPOINTMENTS: 'assessment',
  RETURN_PRECAUTIONS: 'coaching',
};

/**
 * One teach-back item per asked topic (6.3.1): diagnosis (pending results folded
 * in), the main new required medicine (home care folded in), follow-up, warning
 * signs. The item key is the topic itself, so `topicForItemKey` maps it.
 */
function teachBackItems(plan: CallPlan, refs: CallPlanReferenceIndex, family: CallPlanConditionFamily): TeachBackItem[] {
  const byTopic = new Map(plan.teachBack.topics.map((t) => [t.topic, t.keyPoints]));
  const points = (...topics: TeachBackTopic[]) => topics.flatMap((t) => byTopic.get(t) ?? []).slice(0, 3);
  const items: TeachBackItem[] = [];
  const make = (
    key: TeachBackTopic,
    elicit: LocalizedText,
    kps: Array<{ text: string; provenance: CallPlanProvenance }>,
    reteach: LocalizedText,
    priority: 1 | 2
  ) => {
    const loc = kps.map((k) => localized(refs, k.text, k.provenance));
    const mustCover = { en: loc.map((l) => asPoint(l.en)), es: loc.map((l) => asPoint(l.es)) };
    items.push({
      key,
      phase: TOPIC_PHASE[key],
      priority,
      elicit,
      mustCover,
      reteach,
      // Teach-back v3 (WS-C) renders these: the topic's own question (the chest
      // variant for chest pain, the medicine's printed name) and the plan's key points.
      v3: { elicit, keyPoints: mustCover, addLine: reteach },
    });
  };
  const mainPoints = (kps: Array<{ text: string; provenance: CallPlanProvenance }>, lead: LocalizedText): LocalizedText => {
    const loc = kps.map((k) => localized(refs, k.text, k.provenance));
    return {
      en: `${lead.en} ${loc.map((l) => asSentence(l.en)).join(' ')}`.trim(),
      es: `${lead.es} ${loc.map((l) => asSentence(l.es)).join(' ')}`.trim(),
    };
  };
  const MAIN: LocalizedText = { en: 'The main things are:', es: 'Lo principal es:' };

  const diagnosis = points('DIAGNOSIS_AND_UNCERTAINTY', 'PENDING_RESULTS');
  if (diagnosis.length > 0) make('DIAGNOSIS_AND_UNCERTAINTY', TEACH_BACK_V3_QUESTIONS.diagnosis, diagnosis, mainPoints(diagnosis, MAIN), 2);

  const required = plan.medicines.find((m) => m.kind === 'required');
  const medicine = points('MEDICATIONS_START', 'HOME_CARE');
  if (required && medicine.length > 0) {
    const ask = TEACH_BACK_V3_QUESTIONS.medicine;
    make(
      'MEDICATIONS_START',
      { en: ask.en.replace('{name}', required.name), es: ask.es.replace('{name}', required.name) },
      medicine,
      mainPoints(medicine, MAIN),
      1
    );
  }

  const followUp = points('FOLLOW_UP_APPOINTMENTS');
  if (followUp.length > 0) make('FOLLOW_UP_APPOINTMENTS', TEACH_BACK_V3_QUESTIONS.followUp, followUp, mainPoints(followUp, MAIN), 1);

  const signs = points('RETURN_PRECAUTIONS');
  if (signs.length > 0) {
    const ask = family === 'chest' ? TEACH_BACK_V3_QUESTIONS.warningSignsChestPain : TEACH_BACK_V3_QUESTIONS.warningSigns;
    const loc = signs.map((k) => localized(refs, k.text, k.provenance));
    const { action, catchAll } = { action: plan.warningSigns.er.action, catchAll: plan.warningSigns.catchAll };
    make('RETURN_PRECAUTIONS', ask, signs, {
      en: `The main ones are: ${asSentence(loc.map((l) => asPoint(l.en)).join('; '))} If any of these happen: ${action.en} ${catchAll.en}`,
      es: `Las principales son: ${asSentence(loc.map((l) => asPoint(l.es)).join('; '))} Si pasa alguna: ${action.es} ${catchAll.es}`,
    }, 1);
  }
  return items;
}

/**
 * The plan as the module `buildDiagnosisModuleBlock` renders. null when the
 * emergent tier would be empty (never an empty emergent tier).
 */
export function callPlanToEdModule(
  plan: CallPlan,
  options: CallPlanModuleOptions = { references: loadCallPlanReferences() }
): EdDiagnosisModule | null {
  const refs = options.references;
  const family = conditionFamilyOf(plan.condition.whereToGoConditionId);
  const floorKey = keyedKeyForFamily(family);
  const floor = floorKey ? getEdDiagnosisModule(floorKey) : null;

  const planSigns = [...plan.warningSigns.er.key, ...plan.warningSigns.er.other];
  const plan911: RedFlag[] = [];
  const planEr: RedFlag[] = [];
  planSigns.forEach((sign, i) => {
    const loc = localized(refs, sign.text, sign.provenance);
    const flag: RedFlag = { key: `plan_er_${i + 1}`, en: loc.en, es: loc.es };
    (is911(plan, sign, refs) ? plan911 : planEr).push(flag);
  });

  const emergent: RedFlag[] = [];
  addFlags(emergent, floor?.redFlags.emergent ?? []);
  addFlags(emergent, plan911);
  if (!floor) addFlags(emergent, universal911(refs));
  if (emergent.length === 0) return null;

  const urgent: RedFlag[] = [];
  addFlags(urgent, floor?.redFlags.urgent ?? [], emergent);
  addFlags(urgent, planEr, emergent);

  // Expected course comes from the table and the bank for THIS condition only. The
  // keyed module's own list is not carried over: it names other infections, and a
  // shorter "do not escalate" list can only make Heather more careful.
  const expected: { en: string[]; es: string[] } = { en: [], es: [] };
  if (plan.condition.whereToGoConditionId) {
    for (const e of refs.tableEntries.values()) {
      if (e.conditionId === plan.condition.whereToGoConditionId && e.column === 'expected') {
        expected.en.push(e.text.en);
        expected.es.push(e.text.es);
      }
    }
  }
  for (const e of refs.kb.values()) {
    if (e.section === 'expected' && e.conditionId && plan.condition.kbConditionIds.includes(e.conditionId)) {
      expected.en.push(e.text);
    }
  }

  const hasAntibiotic = plan.medicines.some((m) => m.kind === 'required' && (namesAntibiotic(m.name) || namesAntibiotic(m.quote)));
  const misconception = family === 'infection' && hasAntibiotic ? ANTIBIOTIC_MISCONCEPTION : SNAPSHOT_MISCONCEPTION;
  const keepFloorQuestions = family !== 'infection' || hasAntibiotic;
  const frame: LocalizedText = { en: framing(plan, family, refs, 'en'), es: framing(plan, family, refs, 'es') };

  return {
    key: 'generic',
    label: {
      en: plan.condition.label,
      es: refs.table?.rows.find((r) => r.conditionId === plan.condition.whereToGoConditionId)?.label.es ?? 'Instrucciones del alta',
    },
    plainLanguageFraming: frame,
    misconception,
    // R1 WSD-P1-3: the infection module's antibiotic question and key point only
    // when the papers start an antibiotic (an RA pick of infection on papers with
    // none gets the papers' warning-sign question instead).
    keyQuestion: (keepFloorQuestions ? floor?.keyQuestion : undefined) ?? GENERIC_KEY_QUESTION,
    inEd: {
      plainLanguageFraming: frame,
      keyPoint: (keepFloorQuestions ? floor?.inEd?.keyPoint : undefined) ?? GENERIC_IN_ED_KEY_POINT,
    },
    // R3 N-14 (F-28 residual): with teach-back one pass the renderer takes the
    // keyed module's v3 in-ED key point (one question per turn) over inEd.keyPoint.
    ...(keepFloorQuestions && (floor?.v3?.inEdKeyPoint || floor?.v3?.inEdKeyPointStudy)
      ? {
          v3: {
            ...(floor.v3.inEdKeyPoint ? { inEdKeyPoint: floor.v3.inEdKeyPoint } : {}),
            ...(floor.v3.inEdKeyPointStudy ? { inEdKeyPointStudy: floor.v3.inEdKeyPointStudy } : {}),
          },
        }
      : {}),
    followUpGuidance: { en: followUpGuidance(plan, 'en'), es: followUpGuidance(plan, 'es') },
    expectedCourse: expected,
    redFlags: { emergent, urgent },
    teachBackItems: teachBackItems(plan, refs, family),
    source: 'discharge_document',
    ...(floor?.crossRouteNote ? { crossRouteNote: floor.crossRouteNote } : {}),
  };
}
