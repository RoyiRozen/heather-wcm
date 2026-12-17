/**
 * Patient summary: what one conversation's draft is built from (pure). The
 * loader (context.ts) reads the rows; this maps them to SummaryInputs, scoped
 * and compact: the numbered turns, a short id-tagged fact list (follow-ups,
 * medicines, warning signs, the red flags raised on this call), the contacts
 * code picked, the names of the patient's medicines. Never the raw case
 * context: paper facts come from readPaperFacts, the rest from named keys.
 */
import { DEFAULT_PATIENT_TIMEZONE } from '../../../../../packages/storage/src/lib/local-time';
import { edPatientTimeZoneFromCaseContext } from '../../../../../packages/triage/src/ed-pilot/hours';
import type { DischargePaperFacts } from '../../../../../packages/triage/src/paper-facts/types';
import { officeLabel, pickContacts } from '../../../../../packages/triage/src/patient-summary/contacts';
import type { DraftEligibilityInput } from '../../../../../packages/triage/src/patient-summary/eligibility';
import type {
  MedicineAction,
  SummaryFact,
  SummaryInputs,
  SummaryTurn,
} from '../../../../../packages/triage/src/patient-summary/types';

export const TURN_MAX_CHARS = 600;
export const TURNS_MAX_TOTAL_CHARS = 20_000;
const MAX_FOLLOW_UPS = 4;
const MAX_MEDICINES = 15;
const MAX_WARNINGS = 8;
const FACT_TEXT_MAX = 220;

export interface RawSummaryData {
  patient: {
    id: string;
    firstName: string | null;
    language: string | null;
    caseContext: unknown;
    coordinatorPhone: string | null;
    phone: string | null;
    optOutAt: Date | null;
  };
  isEd: boolean;
  isConsumer: boolean;
  transcript: { id: string; messages: unknown; startedAt: Date; updatedAt: Date };
  session: { contactedRole: string | null; endedAt: Date | null } | null;
  callVariant: string | null;
  paperFacts: DischargePaperFacts | null;
  medications: ReadonlyArray<{
    medicationName: string;
    dosage: string | null;
    frequency: string | null;
    dischargeDirective: string | null;
    isActive: boolean | null;
  }>;
  escalations: ReadonlyArray<{ id: string; level: string; promptType: string; reason: string }>;
  symptomChecks: ReadonlyArray<{ id: string; family: string; decision: string | null }>;
  edOffice: { phone: string; hoursSet: boolean } | null;
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      return record(JSON.parse(value));
    } catch {
      return {};
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function cap(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 3).trimEnd()}...` : t;
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text : ''))
      .join(' ');
  }
  return '';
}

/**
 * Patient and Heather turns, numbered from 1 in conversation order. System and
 * tool turns are dropped; an SMS turn's "[AI Actions: ...]" suffix (never sent
 * to the patient) is stripped. Over the total cap, the first four turns and
 * the most recent ones that fit are kept, with their original numbers.
 */
export function transcriptTurns(messages: unknown): SummaryTurn[] {
  if (!Array.isArray(messages)) return [];
  const all: SummaryTurn[] = [];
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue;
    const role = (m as { role?: unknown }).role;
    if (role !== 'user' && role !== 'assistant') continue;
    const text = contentText((m as { content?: unknown }).content)
      .replace(/\s*\[AI Actions:[\s\S]*$/i, '')
      .trim();
    if (!text) continue;
    all.push({ n: all.length + 1, role: role === 'user' ? 'patient' : 'heather', text: cap(text, TURN_MAX_CHARS) });
  }
  const total = all.reduce((sum, t) => sum + t.text.length, 0);
  if (total <= TURNS_MAX_TOTAL_CHARS) return all;
  const head = all.slice(0, 4);
  let budget = TURNS_MAX_TOTAL_CHARS - head.reduce((sum, t) => sum + t.text.length, 0);
  const tail: SummaryTurn[] = [];
  for (let i = all.length - 1; i >= head.length && budget > 0; i -= 1) {
    budget -= all[i].text.length;
    if (budget >= 0) tail.unshift(all[i]);
  }
  return [...head, ...tail];
}

function medicineAction(raw: string | null | undefined): MedicineAction {
  const v = (raw ?? '').trim().toLowerCase();
  return v === 'start' || v === 'stop' || v === 'change' || v === 'continue' ? v : 'unknown';
}

const ACTION_WORD: Record<MedicineAction, string> = {
  start: 'NEW (start)',
  stop: 'STOP taking',
  change: 'CHANGED',
  continue: 'keep taking as before',
  unknown: 'on the list',
};

interface FollowUpSource {
  provider?: string | null;
  place?: string | null;
  department?: string | null;
  title?: string | null;
  date?: string | null;
  time?: string | null;
  window?: string | null;
  phone?: string | null;
}

function followUpSources(paperFacts: DischargePaperFacts | null, caseContext: Record<string, unknown>): FollowUpSource[] {
  if (paperFacts && paperFacts.followUps.length > 0) {
    return paperFacts.followUps.map((f) => ({
      provider: f.provider,
      place: f.place,
      department: f.department,
      title: f.title,
      date: f.date,
      time: f.time,
      window: f.window,
      phone: f.phone,
    }));
  }
  const structured = Array.isArray(caseContext.followUpsStructured) ? caseContext.followUpsStructured : [];
  return structured.map((raw) => {
    const f = record(raw);
    return {
      provider: str(f.provider),
      place: str(f.location),
      department: str(f.specialty),
      date: str(f.date),
      time: str(f.time),
      phone: str(f.phone),
    };
  });
}

export interface BuiltSummaryContext {
  inputs: SummaryInputs;
  eligibility: DraftEligibilityInput;
}

export function buildSummaryInputs(raw: RawSummaryData): BuiltSummaryContext {
  const ctx = record(raw.patient.caseContext);
  const turns = transcriptTurns(raw.transcript.messages);
  const facts: SummaryFact[] = [];

  // Follow-ups (fu:N): the papers first, else the chart's structured follow-ups.
  const followUps = followUpSources(raw.paperFacts, ctx).slice(0, MAX_FOLLOW_UPS);
  const offices: Array<{ label: string; phone: string }> = [];
  followUps.forEach((f, i) => {
    const label = [f.provider, f.place ?? f.department].filter(Boolean).join(' at ') || f.title || 'Follow-up visit';
    const when = [f.date ? `on ${f.date}` : null, f.time ? `at ${f.time}` : null, f.window ?? null].filter(Boolean).join(' ');
    facts.push({
      id: `fu:${i + 1}`,
      kind: 'followup',
      text: cap(`Follow-up visit with ${label}${when ? ` ${when}` : ''}`, FACT_TEXT_MAX),
      followUp: {
        label,
        ...(f.date ? { date: f.date } : {}),
        ...(f.time ? { time: f.time } : {}),
        ...(f.window ? { window: f.window } : {}),
        ...(f.phone ? { phone: f.phone } : {}),
      },
    });
    const office = officeLabel(f);
    if (f.phone && office) offices.push({ label: office, phone: f.phone });
  });

  // Medicines (med:N): the papers first, else the active medication rows.
  const medicineNames = new Set<string>();
  if (raw.paperFacts && raw.paperFacts.medications.length > 0) {
    raw.paperFacts.medications.slice(0, MAX_MEDICINES).forEach((m, i) => {
      const action = medicineAction(m.action);
      medicineNames.add(m.name);
      for (const n of m.commonNames) medicineNames.add(n);
      facts.push({
        id: `med:${i + 1}`,
        kind: 'medicine',
        text: cap(
          [`${m.name}${m.commonNames.length ? ` (${m.commonNames.join(', ')})` : ''}`, m.strength, ACTION_WORD[action], m.instructions]
            .filter(Boolean)
            .join(', '),
          FACT_TEXT_MAX
        ),
        medicine: {
          name: m.name,
          commonNames: [...m.commonNames],
          action,
          ...(m.strength ? { strength: m.strength } : {}),
          ...(m.instructions ? { instructions: m.instructions } : {}),
        },
      });
    });
  } else {
    raw.medications
      .filter((m) => m.isActive !== false && m.medicationName.trim())
      .slice(0, MAX_MEDICINES)
      .forEach((m, i) => {
        const action = medicineAction(m.dischargeDirective);
        const instructions = [m.dosage, m.frequency].filter(Boolean).join(' ');
        medicineNames.add(m.medicationName.trim());
        facts.push({
          id: `med:${i + 1}`,
          kind: 'medicine',
          text: cap([m.medicationName.trim(), instructions || null, ACTION_WORD[action]].filter(Boolean).join(', '), FACT_TEXT_MAX),
          medicine: { name: m.medicationName.trim(), commonNames: [], action, ...(instructions ? { instructions } : {}) },
        });
      });
  }
  for (const m of raw.medications) if (m.medicationName.trim()) medicineNames.add(m.medicationName.trim());

  // Warning signs from the papers / chart (warn:N).
  const warnings = (Array.isArray(ctx.warningSymptoms) ? ctx.warningSymptoms : [])
    .map(str)
    .filter((w): w is string => !!w)
    .slice(0, MAX_WARNINGS);
  warnings.forEach((w, i) => facts.push({ id: `warn:${i + 1}`, kind: 'warning', text: cap(w, FACT_TEXT_MAX) }));

  // Red flags raised on this call (esc:<id>, chk:<id>).
  for (const e of raw.escalations) {
    const topic = e.promptType.replace(/[_-]+/g, ' ').trim();
    facts.push({
      id: `esc:${e.id}`,
      kind: 'escalation',
      text: cap(`Red flag raised on this call (${e.level}): ${topic}. ${e.reason}`, FACT_TEXT_MAX),
      redFlag: { severity: (['emergency', 'urgent', 'moderate'].includes(e.level) ? e.level : 'urgent') as 'emergency' | 'urgent' | 'moderate', topic: e.promptType },
    });
  }
  for (const c of raw.symptomChecks) {
    if (c.decision !== 'red' && c.decision !== 'yellow') continue;
    facts.push({
      id: `chk:${c.id}`,
      kind: 'check',
      text: cap(`Symptom check on this call: ${c.family.replace(/[_-]+/g, ' ')} (${c.decision === 'red' ? 'emergency' : 'same day'})`, FACT_TEXT_MAX),
      redFlag: { severity: c.decision, topic: c.family },
    });
  }

  const lane = raw.isEd ? 'ed' : 'hf';
  const contacts = pickContacts({
    lane,
    followUpOffices: offices,
    edOffice: raw.edOffice,
    careTeam: lane === 'hf' ? { label: null, phone: raw.patient.coordinatorPhone } : null,
  });

  const verifiedQuotes = [
    ...warnings,
    ...(raw.paperFacts?.medications ?? []).map((m) => m.instructions ?? '').filter((q) => q.length >= 12),
  ].slice(0, 20);

  const endedAt = raw.session?.endedAt ?? raw.transcript.updatedAt;
  const durationSeconds =
    endedAt && raw.transcript.startedAt ? Math.max(0, Math.round((endedAt.getTime() - raw.transcript.startedAt.getTime()) / 1000)) : null;

  return {
    inputs: {
      patientFirstName: raw.patient.firstName,
      language: 'en',
      lane,
      channel: 'voice',
      timeZone: edPatientTimeZoneFromCaseContext(raw.patient.caseContext) ?? DEFAULT_PATIENT_TIMEZONE,
      conversationAt: raw.transcript.startedAt,
      turns,
      facts,
      contacts,
      medicineNames: [...medicineNames],
      verifiedQuotes,
    },
    eligibility: {
      patientTurns: turns.filter((t) => t.role === 'patient').length,
      durationSeconds,
      contactedRole: raw.session?.contactedRole ?? 'patient',
      language: raw.patient.language,
      callVariant: raw.callVariant,
      isConsumer: raw.isConsumer,
      optedOut: !!raw.patient.optOutAt,
      hasPhone: !!raw.patient.phone,
    },
  };
}
