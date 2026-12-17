/**
 * FEATURE_DISCHARGE_PHOTOS: page texts -> checked facts for one packet
 * (plan 3.6), through ports.extract and ports.chart, then the pure checks in
 * packages/triage/src/discharge-photos/facts.ts. Never writes the chart.
 *
 * Logs carry counts and fixed codes only: never page text, facts, names or MRNs.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import type { Patient } from '../../../../../packages/storage/src/schema';
import {
  buildDischargePhotoFacts,
  checkPaperworkIdentity,
  countUsableFacts,
  findChartConflicts,
  joinPageTexts,
} from '../../../../../packages/triage/src/discharge-photos/facts';
import {
  EXTRACTION_INPUT_CAP_CHARS,
  type BuildFactsResult,
  type ChartSnapshot,
  type DischargePhotoPorts,
} from '../../../../../packages/triage/src/discharge-photos/types';

const logger = createLogger('discharge-photos');

async function resolvePorts(ports?: Partial<DischargePhotoPorts>): Promise<DischargePhotoPorts> {
  const { resolveDischargePhotoPorts } = await import('./ports');
  return resolveDischargePhotoPorts(ports);
}

/**
 * Extract (regex + LLM, on the joined pages capped at 12,000 characters),
 * check every fact against the pages, check the name and MRN, and mark chart
 * conflicts. `suggested` follows the build rules: a name mismatch holds the
 * papers, no usable fact asks for a retake, otherwise ready. Extraction errors
 * propagate (the worker treats them as transient).
 */
export async function buildFactsForPacket(
  i: {
    patient: Pick<Patient, 'id' | 'firstName' | 'lastName' | 'caseContext'>;
    pageTexts: string[];
    chart: ChartSnapshot;
    now: Date;
  },
  ports?: Partial<DischargePhotoPorts>
): Promise<BuildFactsResult> {
  const p = ports?.extract ? (ports as DischargePhotoPorts) : await resolvePorts(ports);
  const pageTexts = i.pageTexts.map((t) => (typeof t === 'string' ? t : ''));
  const joined = joinPageTexts(pageTexts);
  const truncated = joined.length > EXTRACTION_INPUT_CAP_CHARS;
  const { parsed, llm } = await p.extract(truncated ? joined.slice(0, EXTRACTION_INPUT_CAP_CHARS) : joined);

  const built = buildDischargePhotoFacts({ parsed, llm, pageTexts, now: i.now, truncated });
  const identity = checkPaperworkIdentity({
    nameOnPaper: built.nameOnPaper,
    mrnOnPaper: built.mrnOnPaper,
    patient: { firstName: i.patient.firstName ?? null, lastName: i.patient.lastName ?? null },
    chartMrn: i.chart?.mrn ?? null,
  });
  const facts = findChartConflicts(built.facts, i.chart);
  const conflictsCount = facts.filter((f) => f.conflict && f.verified && !f.suspicious).length;
  const usableCount = countUsableFacts(facts);
  const suggested: BuildFactsResult['suggested'] =
    identity.result === 'mismatch' ? 'held' : usableCount > 0 ? 'ready' : 'needs_retake';

  logger.info('Discharge photo facts built', {
    callflowEvent: 'discharge_photos.facts_built',
    patientId: i.patient.id,
    pages: pageTexts.length,
    facts: facts.length,
    usable: usableCount,
    droppedUnverified: built.droppedUnverified,
    suspiciousDropped: built.suspiciousDropped,
    conflicts: conflictsCount,
    identity: identity.result,
    identityNote: identity.note,
    truncated,
    suggested,
  });

  return {
    facts: { ...built, facts },
    identityCheck: identity.result,
    identityNote: identity.note,
    conflictsCount,
    suspiciousDropped: built.suspiciousDropped,
    usableCount,
    suggested,
  };
}

// ============================================================================
// Chart snapshot (read only)
// ============================================================================

type Json = Record<string, unknown>;

function parseCaseContext(raw: unknown): Json {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Json;
  if (typeof raw !== 'string' || raw.trim().length === 0) return {};
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
  } catch {
    return {};
  }
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
}

function followUpsFrom(v: unknown): ChartSnapshot['followUps'] {
  if (!Array.isArray(v)) return [];
  const out: ChartSnapshot['followUps'] = [];
  for (const entry of v) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as Json;
    const provider = str(e.provider) ?? undefined;
    const date = str(e.date) ?? undefined;
    if (provider || date) out.push({ ...(provider ? { provider } : {}), ...(date ? { date } : {}) });
  }
  return out;
}

function dateString(v: unknown): string | null {
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.toISOString().slice(0, 10) : null;
  return str(v);
}

async function loadActiveMedications(patientId: string): Promise<ChartSnapshot['medications']> {
  const { fetchPatientMedicationsDetailed } = await import('../hf-profile-context');
  const rows = await fetchPatientMedicationsDetailed(patientId);
  return rows
    .filter((r) => typeof r.name === 'string' && r.name.trim().length > 0)
    .map((r) => ({ name: r.name, dosage: r.dosage ?? null, directive: r.dischargeDirective ?? null }));
}

/**
 * Active medication rows, follow-ups, discharge date and MRN from the chart
 * (read only). An unknown patient or a failed read gives an empty snapshot,
 * which means no conflicts.
 */
export async function loadChartSnapshot(patientId: string, ports?: Partial<DischargePhotoPorts>): Promise<ChartSnapshot> {
  const empty: ChartSnapshot = { medications: [], followUps: [], dischargeDate: null, mrn: null };
  const p = ports?.patients ? (ports as DischargePhotoPorts) : await resolvePorts(ports);
  const patient = await p.patients.findById(patientId);
  if (!patient) return empty;

  const ctx = parseCaseContext(patient.caseContext);
  const summary = parseCaseContext(ctx.dischargeSummary);
  const followUps = followUpsFrom(ctx.followUpsStructured);
  const summaryFollowUps = followUps.length > 0 ? followUps : followUpsFrom(summary.followUpsStructured);

  let medications: ChartSnapshot['medications'] = [];
  try {
    medications = await loadActiveMedications(patientId);
  } catch (error) {
    logger.warn('Discharge photo chart medications unavailable', {
      callflowEvent: 'discharge_photos.chart_meds_failed',
      patientId,
      error: error instanceof Error ? error.name : 'unknown',
    });
  }

  const row = patient as Patient & { dischargeDate?: unknown; mrn?: unknown };
  return {
    medications,
    followUps: summaryFollowUps,
    dischargeDate: dateString(row.dischargeDate) ?? dateString(ctx.dischargeDate) ?? dateString(summary.dischargeDate),
    mrn: str(row.mrn) ?? str(summary.mrn),
  };
}
