/**
 * ED episode client — the shapes `assembleEpisode` returns, plus the
 * simulation endpoints.
 *
 * `EpisodeSummary` mirrors `apps/api/src/lib/ed-episode.ts`. It deliberately
 * says nothing about where the rows came from: the same type serves the
 * fictional simulation today and a real patient's episode tomorrow, so
 * `EpisodePanel` never has to learn the difference.
 */
import { api, apiFetch } from '../api';
import { getPrimaryApiBaseUrl } from '../lib/runtimeTargets';

export type TouchpointStatus =
  | 'done'
  | 'reached'
  | 'not_reached'
  | 'skipped'
  | 'deferred'
  | 'upcoming';

export interface EpisodeTouchpoint {
  purpose: string;
  channel: 'call' | 'sms';
  plannedAt: string;
  status: TouchpointStatus;
  reason?: string;
  transcriptId?: string;
}

export interface EpisodeItem {
  key: string;
  kind: string;
  at: string;
  summary: string;
  refType?: string;
  refId?: string;
  outcome?: string;
  verification?: string;
  backfilled?: boolean;
}

export interface EpisodeHandoff {
  key: string;
  at: string;
  reason: string;
  proposedAction: string;
  summary: string;
  refType?: string;
  refId?: string;
  promisedToPatientAt?: string;
  promiseKeptAt?: string;
}

export interface EpisodeDay {
  day: number;
  date: string;
  touchpoints: EpisodeTouchpoint[];
  found: EpisodeItem[];
  heatherDid: EpisodeItem[];
  handedOff: EpisodeHandoff[];
}

export interface EpisodeCloseOut {
  found: number;
  closedByHeather: number;
  closedWithPatient: number;
  handedOff: number;
  stillOpen: number;
  followUp: {
    required: boolean;
    status: 'attended' | 'booked' | 'unbooked' | 'missed' | 'waived' | 'none';
    bookedBy?: string;
    destinationLabel?: string;
    attendedAt?: string;
  };
  comprehension: {
    requiredItems: number;
    correctAtClose: number;
    reTaught: number;
    readerAgreementPct: number | null;
  };
  coverage: { payerClass: string; confirmedBy?: string; conflict: boolean };
  escalations: { emergency: number; urgent: number; verified: number };
  promises: { made: number; kept: number; open: number };
  reachRate: { planned: number; reached: number };
}

export interface EpisodeSummary {
  patientLabel: string;
  pathway: {
    presetKey: string;
    diagnosisLabel: string;
    payerClass: string;
    language: string;
  };
  days: EpisodeDay[];
  closeOut: EpisodeCloseOut;
}

export interface EpisodeRoutingEntry {
  requirementId: string;
  requirementType: string;
  specialty: string | null;
  destinationKind: string | null;
  decision: {
    action: string;
    destinationId?: string | null;
    basis?: string[];
    secondary?: Array<{ destinationId: string; kind: string; reason: string }>;
  };
}

export interface EpisodeSimulationRun {
  archetypeKey: string;
  label: string;
  episode: EpisodeSummary;
  narrative: string[];
  routing: EpisodeRoutingEntry[];
  scheduling: {
    introAt: string;
    sameDayRequestedAt: string;
    sameDayScheduledAt: string;
    deferral: { from: string; to: string; reason: string } | null;
  };
  diagnosisModule: { kind: 'keyed' | 'generic'; key: string; label: string };
}

export interface EpisodeArchetypeSummary {
  key: string;
  label: string;
}

export function fetchEdEpisodeSimulationStatus(): Promise<{ enabled: boolean }> {
  return apiFetch('/api/ed-episode-simulation/status');
}

export function fetchEdEpisodeArchetypes(): Promise<{
  archetypes: EpisodeArchetypeSummary[];
}> {
  return apiFetch('/api/ed-episode-simulation/archetypes');
}

export function fetchEdEpisodeSimulation(key: string): Promise<EpisodeSimulationRun> {
  return apiFetch(`/api/ed-episode-simulation/run/${encodeURIComponent(key)}`);
}

/** The receipt is HTML, not JSON — callers open it in a tab rather than parsing it. */
export function edEpisodeReceiptUrl(key: string): string {
  return `/api/ed-episode-simulation/run/${encodeURIComponent(key)}/receipt`;
}

/**
 * A real patient's episode (Wave C: `PatientEpisodeSection`). Same
 * `EpisodeSummary` shape as the simulation, plus the documentation
 * snippets built from it. Renders nothing on 404 (flag off, no protocol,
 * or an unknown patient) — callers treat a thrown error as "hide the panel".
 */
export interface PatientEpisodeResponse extends EpisodeSummary {
  documentation: string[];
}

export function fetchEdEpisodeStatus(): Promise<{ enabled: boolean }> {
  return apiFetch('/api/heather-activity/episode/status');
}

export function fetchPatientEpisode(patientId: string): Promise<PatientEpisodeResponse> {
  return apiFetch(`/api/heather-activity/episode/${encodeURIComponent(patientId)}`);
}

/**
 * G10 — the episode billing card (inpatient/TCM pathway only). The route 404s
 * for every ED treat-and-release preset, so a rejected promise means "render
 * nothing", exactly like the episode itself.
 */
export type BillingRequirementStatus = 'met' | 'not_met' | 'needs_attestation';

export interface BillingRequirementLine {
  key: string;
  label: string;
  status: BillingRequirementStatus;
  evidence: string;
}

export interface BillingCodeLine {
  cpt: string;
  descriptor: string;
  readiness: 'ready' | 'ready_pending_attestation' | 'not_ready' | 'not_applicable';
  units: number;
  requirements: BillingRequirementLine[];
  estShadowDollars: number;
}

export interface EpisodeBillingResponse {
  visitSource: 'care_team_confirmed' | 'patient_reported' | 'none';
  needsAttestation: boolean;
  contacts: Array<{ date: string; actor: string; reached: boolean }>;
  evaluation: {
    periodStart: string;
    periodEnd: string;
    contactDeadline: string;
    visitDeadlineHighComplexity: string;
    visitDeadlineModerateComplexity: string;
    selectedCode: string | null;
    cpts: BillingCodeLine[];
    warnings: string[];
    catalogVersion: string;
  };
}

export function fetchPatientEpisodeBilling(patientId: string): Promise<EpisodeBillingResponse> {
  return apiFetch(`/api/heather-activity/episode/${encodeURIComponent(patientId)}/billing`);
}

/**
 * The real-patient receipt route requires auth (Bearer header, no cookie
 * fallback), so it cannot be opened as a plain link the way the simulation's
 * receipt is — same reasoning as `fetchRecordingPlayback` in `api.ts`.
 * Fetch it as a blob and hand the caller an object URL to open.
 */
export async function fetchPatientEpisodeReceiptBlob(patientId: string): Promise<Blob> {
  const token = api.getToken();
  const response = await fetch(
    `${getPrimaryApiBaseUrl()}/api/heather-activity/episode/${encodeURIComponent(patientId)}/receipt`,
    { headers: token ? { Authorization: `Bearer ${token}` } : {}, cache: 'no-store' }
  );
  if (!response.ok) {
    if (response.status === 401) window.dispatchEvent(new CustomEvent('auth:unauthorized'));
    throw new Error(`Episode receipt failed (${response.status})`);
  }
  return response.blob();
}
