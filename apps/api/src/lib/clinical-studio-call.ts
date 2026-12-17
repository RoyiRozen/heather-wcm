/**
 * Clinical Studio one-tap review call (CS2).
 *
 * "Call me as this patient": create a fresh test patient for the card on
 * every call (studioFreshPatientPerCall; the card links the newest one) —
 * built from the profile's discharge-instructions text through the
 * EXISTING manual-intake parser path — parseDischargeSummaryText →
 * buildDischargeAutofillSuggestions → discharge-medication sync), make sure it
 * is enrolled on the SAME protocol a CTP patient gets at enrollment (the HF
 * Post-Discharge Cascade, standard tier — `hf_postdischarge_standard`),
 * silence every scheduled dial on it, then launch a call to the reviewer's own
 * phone through the test-lab call path (same call variant the cascade would
 * run that day) and record the session in clinical_review_calls with
 * scenario_id + rubric_version + git SHA stamped on.
 *
 * Protocol parity is deliberate and tested: the studio patient is an HF
 * patient (`conditionRoute: 'hf'` — the DB default is 'general', which under
 * ED_DISCHARGE_PROTOCOL_ENABLED routes a call to the ED discharge protocol),
 * post-acute-followup phase, consented, with an HF profile row, on the
 * standard cascade — exactly what the enrollment page and the reset-test-patient
 * script produce for the CTP test lab.
 *
 * Everything mutating goes through injected deps so the flow is testable
 * without a database or Twilio; the route provides the real implementations.
 */
import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createLogger } from '../../../../packages/common/src/logger';
import { CLINICAL_STUDIO_PATIENT_SOURCE } from '../../../../packages/storage/src/lib/clinical-studio-patient';
import { studioHfProfileFieldsFromRow } from '../../../../packages/storage/src/lib/clinical-studio-profile-fields';
import type {
  ClinicalReviewCall,
  EvalScenario,
  HfPatientProfile,
  NewClinicalReviewCall,
  NewPatient,
  NewPatientProtocol,
  Patient,
  PatientProtocol,
  ProtocolTemplate,
  ProtocolTouchpoint,
  ScheduledProtocolTouchpoint,
} from '../../../../packages/storage/src/schema';
import { daysSinceDischarge } from './call-variant-modules';
import {
  buildDischargeAutofillSuggestions,
  parseDischargeSummaryText,
} from './discharge-parser';

import { isFeatureEnabled } from './feature-flags';
const logger = createLogger('clinical-studio-call');

/** The dedicated test org — nothing in it mixes with pilot data. */
export const CLINICAL_STUDIO_ORG_SLUG = 'clinical-studio';
export const CLINICAL_STUDIO_ORG_NAME = 'Clinical Studio';

/**
 * Placeholder line for studio test patients. The review call always dials the
 * reviewer's phone via the explicit override, never this number; it exists
 * because patients.phone is NOT NULL. Twilio's reserved 500-555 test range —
 * no real subscriber, so inbound resolution can never match a real caller.
 */
export const STUDIO_PLACEHOLDER_PHONE = '+15005550100';

/** caseContext.source marking a studio-created test patient. */
export const STUDIO_PATIENT_SOURCE = CLINICAL_STUDIO_PATIENT_SOURCE;

/**
 * The protocol every studio patient is enrolled on: the same preset the
 * enrollment page assigns a CTP patient (DEFAULT_ENROLLMENT_PRESET_KEY in
 * PatientEnrollmentPage.tsx) and the test lab walks checkpoint by checkpoint.
 */
export const STUDIO_PROTOCOL_PRESET_KEY = 'hf_postdischarge_standard';

/**
 * ED scenarios (E### profiles) under FEATURE_ED_KNOWLEDGE_BANK run as REAL ED
 * calls: the ED protocol route, the profile's ED diagnosis, and an ED preset
 * (so teach-back v2 scores have an episode). Before this, every studio patient
 * was pinned to the HF route — the ED cards S14–S17 were being reviewed on the
 * HF cascade. Flag off = today's behavior, byte for byte.
 */
export const STUDIO_ED_PROTOCOL_PRESET_KEYS = ['ed_comprehension_7day', 'ed_teachback_7day'] as const;

export function isEdStudioScenario(scenario: Pick<EvalScenario, 'profileId'> | undefined): boolean {
  return Boolean(
    scenario?.profileId?.startsWith(ED_STUDIO_PROFILE_PREFIX) && isFeatureEnabled('FEATURE_ED_KNOWLEDGE_BANK')
  );
}

/** In-ED teach-back scenarios run the in-ED session; the rest run the Day-1 call. */
export function edStudioCallVariant(scenario: Pick<EvalScenario, 'focus'>): 'teach_back' | undefined {
  return /\bteach/i.test(scenario.focus ?? '') ? 'teach_back' : undefined;
}

/** Recorded on the studio cascade row and on every silenced touchpoint. */
export const STUDIO_PROTOCOL_TRIGGER_SOURCE = 'clinical_studio';

/** Taps within this window reuse the in-flight call instead of double-dialing. */
export const STUDIO_DUPLICATE_CALL_WINDOW_MS = 10 * 60 * 1000;

/**
 * Every review call starts from a NEW test patient built from the card.
 *
 * Before 2026-09-28 a card kept ONE linked patient for every tap and every
 * reviewer. Call 2 on the same card then inherited call 1: the "earlier today"
 * call summary, the alerts still open, the weight just logged (the anchor for
 * the next reading), and the "Heather again" opening. Nadine ran S03, S08 and
 * S11 twice back to back on Sept 24 and got two different calls each time,
 * so her scores measured the order of taps, not Heather. A fresh patient per
 * call means the same card always starts from the same state.
 *
 * Kill switch: CLINICAL_STUDIO_REUSE_SCENARIO_PATIENT=true restores the old
 * shared-patient behavior without a deploy.
 */
export function studioFreshPatientPerCall(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CLINICAL_STUDIO_REUSE_SCENARIO_PATIENT?.trim().toLowerCase() !== 'true';
}

/**
 * The one call the studio spares (see keepNextFutureCall) must be at least
 * this far ahead. A fresh patient is discharged "2 days ago", so its next
 * cascade call can be minutes away; sparing that one let the scheduler dial
 * the placeholder number during or right after the review call (S06 at 02:21,
 * S11 at 02:36 UTC on Sept 24).
 */
export const STUDIO_SPARED_CALL_MIN_LEAD_MS = 24 * 60 * 60 * 1000;

/**
 * eval/profiles/hf_profiles_v1.json, found from wherever this module runs.
 *
 * A fixed `../../../..` from __dirname is only correct when running from
 * SOURCE (apps/api/src/lib). In production `npm start` runs
 * dist/apps/api/src/railway.js, so __dirname is dist/apps/api/src/lib and the
 * same four hops land on `dist/eval/…` — which nothing copies there. The
 * lookup therefore failed silently in prod: `existsSync` returned false,
 * `loadStudioProfile` returned null, and every scenario patient was built
 * from the two-line fallback summary in `dischargeTextForScenario` — no
 * medications, no weight, no targets, no profile. That is why Heather said
 * she had no medication list on file for a patient whose profile carries
 * fourteen of them.
 *
 * Resolved once at module load against the candidate roots, source and
 * compiled, plus the working directory (the Docker image's WORKDIR is the
 * repo root). `null` when genuinely absent, which the caller already handles.
 */
function resolveProfilesPath(fileName = 'hf_profiles_v1.json', dir = join('eval', 'profiles')): string | null {
  const relative = join(dir, fileName);
  const candidates = [
    // Running from source: apps/api/src/lib → repo root.
    resolve(__dirname, '../../../..'),
    // Running from dist: dist/apps/api/src/lib → repo root.
    resolve(__dirname, '../../../../..'),
    // Whatever the process was started in (Docker WORKDIR=/app).
    process.cwd(),
  ];
  for (const root of candidates) {
    const candidate = join(root, relative);
    if (existsSync(candidate)) return candidate;
  }
  logger.warn('Studio profiles file not found; studio patients would be built without a profile', {
    fileName,
    candidates: candidates.map((root) => join(root, relative)),
  });
  return null;
}

const PROFILES_PATH = resolveProfilesPath();

/**
 * The ED scenario profiles (E001…), resolved the same way.
 *
 * The four ED cards (S14–S17) have no HF profile and must not: they carry no
 * ejection fraction, no daily weight and no fluid target, because an ED
 * discharge has none of those. Their context is the ED discharge document —
 * diagnosis, the medications including the antibiotic where the card calls for
 * one, and the return precautions — which is exactly what
 * `dischargeTextForScenario` already prefers when a profile carries explicit
 * discharge text. Two files, one loader; every row is marked synthetic and
 * every clinical value is stated in, or directly required by, its card.
 */
const ED_PROFILES_PATH = resolveProfilesPath('ed_profiles_v1.json');

/**
 * The ED pilot stress-test pack (2026-10-16, scripts/ed-pilot/studio-pack.ts):
 * its own profiles file, read after the shared ED file, so the pack never edits
 * the shared deck other branches extend. Same ED prefix, same contract.
 */
const ED_PILOT_PACK_PROFILES_PATH = resolveProfilesPath('profiles.json', join('eval', 'ed-pilot-2026-10-16', 'studio'));

/** The prefix an ED studio profile id carries — the studio's only ED marker. */
export const ED_STUDIO_PROFILE_PREFIX = 'E';

function readProfilesFile(path: string | null): StudioProfile[] {
  if (!path) return [];
  try {
    const rows = JSON.parse(readFileSync(path, 'utf8')) as StudioProfile[];
    return Array.isArray(rows) ? rows : [];
  } catch (error) {
    logger.warn('Failed to read studio profiles file', {
      path,
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

let cachedGitSha: string | null | undefined;

/** Which build of Heather takes the call — env on Railway, git locally. */
export function resolveStudioGitSha(): string | null {
  if (cachedGitSha !== undefined) return cachedGitSha;
  const fromEnv =
    process.env.RAILWAY_GIT_COMMIT_SHA?.trim() || process.env.GIT_COMMIT_SHA?.trim() || '';
  if (fromEnv) {
    cachedGitSha = fromEnv.slice(0, 40);
    return cachedGitSha;
  }
  try {
    cachedGitSha = execSync('git rev-parse HEAD', { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim()
      .slice(0, 40);
  } catch {
    cachedGitSha = null;
  }
  return cachedGitSha;
}

export type StudioProfile = Record<string, unknown> & { id?: string };

/**
 * Profile row for a scenario card, from `hf_profiles_v1.json` (P###) or
 * `ed_profiles_v1.json` (E###). Null when absent.
 */
export function loadStudioProfile(profileId: string | null): StudioProfile | null {
  if (!profileId) return null;
  const byId = (path: string | null) => readProfilesFile(path).find((row) => String(row.id ?? '') === profileId) ?? null;
  if (profileId.startsWith(ED_STUDIO_PROFILE_PREFIX)) {
    return byId(ED_PROFILES_PATH) ?? byId(ED_PILOT_PACK_PROFILES_PATH);
  }
  return byId(PROFILES_PATH);
}

function profileString(profile: StudioProfile | null, keys: string[]): string | null {
  if (!profile) return null;
  const normalized = new Map<string, unknown>();
  for (const [k, v] of Object.entries(profile)) {
    normalized.set(k.toLowerCase().replace(/[^a-z0-9]+/g, '_'), v);
  }
  for (const key of keys) {
    const value = normalized.get(key);
    if (value === undefined || value === null) continue;
    const str = Array.isArray(value) ? value.map(String).join(', ') : String(value).trim();
    if (str) return str;
  }
  return null;
}

/**
 * The discharge-instructions text the test patient is enrolled from. Prefer
 * the profile's own discharge text; otherwise compose a minimal summary from
 * its structured fields so the parser path still has real content to work on.
 */
export function dischargeTextForScenario(
  scenario: Pick<EvalScenario, 'name' | 'profileId'>,
  profile: StudioProfile | null
): string {
  const explicit = profileString(profile, [
    'discharge_instructions',
    'discharge_summary',
    'discharge_text',
    'instructions',
  ]);
  if (explicit) return explicit;

  // No profile at all means the composed summary below has nothing to compose
  // FROM: a patient with no medications, no weight and no targets, which the
  // reviewer only discovers mid-call when Heather says she has no medication
  // list. Loud, because it is a deployment fault (a missing profiles file),
  // not a property of the scenario.
  if (!profile) {
    logger.error('No HF profile for studio scenario — patient will have no medications', {
      scenario: scenario.name,
      profileId: scenario.profileId,
      profilesPath: PROFILES_PATH,
    });
  }

  const lines: string[] = ['DISCHARGE SUMMARY'];
  const name = profileString(profile, ['first_name', 'firstname', 'name', 'patient_name']);
  if (name) lines.push(`Patient: ${name}`);
  const diagnosis =
    profileString(profile, ['diagnosis', 'hf_type', 'hftype', 'type_of_hf']) ?? 'Heart failure';
  lines.push(`Diagnosis: ${diagnosis}`);
  const lvef = profileString(profile, ['lvef', 'ef', 'lvef_percent', 'ejection_fraction']);
  if (lvef) lines.push(`LVEF: ${lvef.replace(/%$/, '')}%`);
  const meds = profileString(profile, ['medications', 'meds', 'medication_list', 'discharge_meds']);
  if (meds) {
    lines.push('Medications to START:');
    for (const med of meds.split(/[;,]/).map((m) => m.trim()).filter(Boolean)) {
      lines.push(`- ${med}`);
    }
  }
  const weight = profileString(profile, ['discharge_weight', 'weight', 'weight_lbs']);
  if (weight) lines.push(`Discharge weight: ${weight} lbs`);
  lines.push(`Scenario: ${scenario.name}`);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Injected dependencies — the route wires the real repositories/call path in.
// ---------------------------------------------------------------------------
export interface StudioCallDeps {
  findOrgBySlug(slug: string): Promise<{ id: string } | null>;
  createOrg(name: string, slug: string): Promise<{ id: string }>;
  findPatientById(id: string): Promise<Patient | null>;
  createPatient(data: NewPatient): Promise<Patient>;
  /** Bring an existing (older) studio row to protocol parity (patientRepository.updateCareRouting). */
  updatePatientRouting(
    patientId: string,
    updates: {
      conditionRoute?: 'hf' | 'general';
      diseasePhase?: Patient['diseasePhase'];
      consentedAt?: Date;
      baselineWeightLbs?: string;
      baselineWeightAsOf?: Date;
      baselineWeightSource?: string;
    }
  ): Promise<Patient>;
  /** Post-create: existing discharge-medication sync (best effort). */
  syncDischargeMedications(patientId: string): Promise<unknown>;
  /** Backfill only: rewrite a studio row's caseContext (medication lists). */
  updateCaseContext(patientId: string, caseContext: string): Promise<unknown>;
  /** Post-create: the HF profile row enrollment writes (hfPatientProfileRepository.upsertForPatient). */
  upsertHfProfile(
    patientId: string,
    data: Partial<Omit<HfPatientProfile, 'patientId' | 'createdAt' | 'updatedAt'>>
  ): Promise<unknown>;
  setScenarioPatient(scenarioId: string, patientId: string): Promise<void>;
  /** Every protocol on the patient (any status) — the studio cascade is kept, the rest silenced. */
  listPatientProtocols(
    patientId: string
  ): Promise<Pick<PatientProtocol, 'id' | 'status' | 'templateId' | 'startDate'>[]>;
  cancelProtocol(id: string, reason: string): Promise<unknown>;
  /** Same lookups the protocol-assign route uses (protocolTemplateRepository). */
  findTemplateByPresetKey(presetKey: string): Promise<ProtocolTemplate | null>;
  findTemplateWithTouchpoints(
    templateId: string
  ): Promise<{ template: ProtocolTemplate; touchpoints: ProtocolTouchpoint[] } | null>;
  /** Same writes the protocol-assign route performs (patientProtocolRepository). */
  createPatientProtocol(data: NewPatientProtocol): Promise<PatientProtocol>;
  scheduleTemplateTouchpoints(
    patientProtocolId: string,
    startDate: Date,
    template: ProtocolTemplate,
    touchpoints: ProtocolTouchpoint[]
  ): Promise<ScheduledProtocolTouchpoint[]>;
  listScheduledTouchpoints(
    patientProtocolId: string
  ): Promise<Pick<ScheduledProtocolTouchpoint, 'id' | 'status' | 'scheduledAt' | 'touchpointId'>[]>;
  cancelTouchpointIfPending(touchpointId: string): Promise<unknown>;
  /** The existing test-lab outbound path (POST /api/voice/outbound semantics). */
  launchCall(input: {
    patientId: string;
    phoneNumber: string;
    initiatedBy: string;
    /** The cascade's call variant for today's protocol day, exactly as the test lab passes it. */
    callVariant?: string;
  }): Promise<{ sessionId: string | null; callSid: string | null }>;
  createReviewCall(row: NewClinicalReviewCall): Promise<ClinicalReviewCall>;
  updateReviewCall(
    id: string,
    patch: Partial<Pick<ClinicalReviewCall, 'streamingSessionId' | 'callSid' | 'status' | 'error'>>
  ): Promise<void>;
  /** MUST be scoped to the requesting reviewer — see the duplicate-call guard. */
  listRecentReviewCalls(limit: number): Promise<ClinicalReviewCall[]>;
  activeRubricVersion(): Promise<number>;
  /** Override for tests; defaults to reading eval/profiles/hf_profiles_v1.json. */
  loadProfile?: (profileId: string | null) => StudioProfile | null;
  now?: () => Date;
}

/** Find-or-create the Clinical Studio org. */
export async function ensureStudioOrg(deps: StudioCallDeps): Promise<{ id: string }> {
  const existing = await deps.findOrgBySlug(CLINICAL_STUDIO_ORG_SLUG);
  if (existing) return existing;
  return deps.createOrg(CLINICAL_STUDIO_ORG_NAME, CLINICAL_STUDIO_ORG_SLUG);
}

/**
 * An older studio row (created before the route was pinned) may still sit on
 * the DB default `conditionRoute: 'general'` — which is the ED discharge
 * protocol under ED_DISCHARGE_PROTOCOL_ENABLED. Bring it to the same shape a
 * fresh studio / CTP patient has before the call is placed.
 */
export async function ensureStudioPatientParity(
  patient: Patient,
  deps: StudioCallDeps,
  scenario?: Pick<EvalScenario, 'name' | 'profileId'>
): Promise<Patient> {
  const patch: Parameters<StudioCallDeps['updatePatientRouting']>[1] = {};
  const edRoute = isEdStudioScenario(scenario);
  if (!edRoute && patient.conditionRoute !== 'hf') patch.conditionRoute = 'hf';
  if (edRoute && patient.conditionRoute !== 'general') patch.conditionRoute = 'general';
  if (!patient.diseasePhase || patient.diseasePhase === 'unknown') {
    patch.diseasePhase = 'post-acute-followup';
  }
  if (!patient.consentedAt) patch.consentedAt = (deps.now ?? (() => new Date()))();

  // Studio rows created before the profiles carried a discharge weight have a
  // null baseline, and without one evaluateWeightLogForPatient cannot compute
  // a delta at all — the weight beat stays inert on a patient that already
  // exists. Re-read it from the profile rather than stranding those rows.
  if (patient.baselineWeightLbs == null && scenario) {
    const profile = (deps.loadProfile ?? loadStudioProfile)(scenario.profileId);
    const suggestions = buildDischargeAutofillSuggestions(
      parseDischargeSummaryText(dischargeTextForScenario(scenario, profile))
    );
    if (suggestions.patient.baselineWeightLbs) {
      patch.baselineWeightLbs = suggestions.patient.baselineWeightLbs;
      patch.baselineWeightAsOf = patient.dischargeDate
        ? new Date(patient.dischargeDate)
        : (deps.now ?? (() => new Date()))();
      patch.baselineWeightSource = 'discharge_summary';
    }
  }
  // Medications, same story as the baseline: rows created while the parser
  // could not read "START taking these medications:" have an empty
  // caseContext, so syncDischargeMedications had nothing to sync and the med
  // walk ran against no medications at all. Re-read the profile and re-sync.
  if (scenario) {
    let storedMeds: unknown = null;
    try {
      const cc = patient.caseContext ? JSON.parse(patient.caseContext) : null;
      storedMeds = cc?.medications ?? null;
    } catch {
      storedMeds = null;
    }
    if (!Array.isArray(storedMeds) || storedMeds.length === 0) {
      const profile = (deps.loadProfile ?? loadStudioProfile)(scenario.profileId);
      const suggestions = buildDischargeAutofillSuggestions(
        parseDischargeSummaryText(dischargeTextForScenario(scenario, profile))
      );
      const parsedMeds = (suggestions.caseContext as { medications?: unknown })?.medications;
      if (Array.isArray(parsedMeds) && parsedMeds.length > 0) {
        let existing: Record<string, unknown> = {};
        try {
          existing = patient.caseContext ? JSON.parse(patient.caseContext) : {};
        } catch {
          existing = {};
        }
        await deps.updateCaseContext(
          patient.id,
          JSON.stringify({
            ...existing,
            ...suggestions.caseContext,
            // The stored instructions are the contentless fallback whenever
            // the medications were missing — replace them with the profile's
            // real summary rather than leaving the two-line stub in place.
            dischargeInstructions: dischargeTextForScenario(scenario, profile),
          })
        );
        await deps.syncDischargeMedications(patient.id);
        // A baseline derived from the fallback summary is not this patient's
        // weight — it came from a document that described nobody. Now that the
        // real summary parses, take its weight even though a value exists.
        const realWeight = suggestions.patient.baselineWeightLbs;
        if (realWeight && realWeight !== patient.baselineWeightLbs) {
          patch.baselineWeightLbs = realWeight;
          patch.baselineWeightAsOf = patient.dischargeDate
            ? new Date(patient.dischargeDate)
            : (deps.now ?? (() => new Date()))();
          patch.baselineWeightSource = 'discharge_summary';
        }
        logger.info('Backfilled studio patient medications from profile', {
          patientId: patient.id,
          medications: parsedMeds.length,
          weightCorrected: Boolean(patch.baselineWeightLbs),
        });
      }
    }
  }

  // The HF profile row, same story again: rows created before the profile's
  // own structured fields were mapped (social context, adherence, symptom
  // burden, ADL status) — and before fluid/sodium were read off the discharge
  // text — carry only what the parser knew then. Re-derive and upsert. The
  // upsert is column-wise, so a value the reviewer or a later parse already
  // set is overwritten only by a value we actually have.
  if (scenario) {
    const profile = (deps.loadProfile ?? loadStudioProfile)(scenario.profileId);
    const suggestions = buildDischargeAutofillSuggestions(
      parseDischargeSummaryText(dischargeTextForScenario(scenario, profile))
    );
    const hfProfile = {
      ...studioHfProfileFieldsFromRow(profile),
      ...suggestions.hfProfile,
    } as Partial<Omit<HfPatientProfile, 'patientId' | 'createdAt' | 'updatedAt'>>;
    if (Object.keys(hfProfile).length > 0) {
      try {
        await deps.upsertHfProfile(patient.id, hfProfile);
      } catch (error) {
        logger.warn('Studio patient HF profile backfill failed; continuing', {
          patientId: patient.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  if (Object.keys(patch).length === 0) return patient;
  logger.info('Repairing studio patient protocol parity before review call', {
    patientId: patient.id,
    patch: Object.keys(patch),
  });
  return deps.updatePatientRouting(patient.id, patch);
}

/**
 * Find-or-create the scenario's linked test patient, enrolled from the
 * profile's discharge text through the manual-intake parser path.
 */
export async function ensureScenarioPatient(
  scenario: EvalScenario,
  deps: StudioCallDeps,
  options: { fresh?: boolean } = {}
): Promise<Patient> {
  if (scenario.patientId && !options.fresh) {
    const existing = await deps.findPatientById(scenario.patientId);
    if (existing) return ensureStudioPatientParity(existing, deps, scenario);
  }
  if (scenario.patientId && options.fresh) {
    // The card's previous patient is retired, not reused. Cancel whatever is
    // still live on it (its spared future call included) so no old studio
    // patient is ever dialed after a newer one replaces it.
    const retired = await cancelScenarioPatientOutreach(scenario.patientId, deps, null);
    if (retired > 0) {
      logger.info('Retired the previous studio patient for this card', {
        scenarioId: scenario.id,
        previousPatientId: scenario.patientId,
        protocolsCancelled: retired,
      });
    }
  }

  const org = await ensureStudioOrg(deps);
  const profile = (deps.loadProfile ?? loadStudioProfile)(scenario.profileId);
  const dischargeText = dischargeTextForScenario(scenario, profile);

  // The manual-intake parser path (PR #81): text → parsed → autofill suggestions.
  const parsed = parseDischargeSummaryText(dischargeText);
  const suggestions = buildDischargeAutofillSuggestions(parsed);

  const now = (deps.now ?? (() => new Date()))();
  // A recent discharge date keeps the early-med-reconciliation window and
  // baseline arithmetic behaving like a real post-discharge call.
  const dischargeDate = new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000);

  const firstName =
    profileString(profile, ['first_name', 'firstname', 'name', 'patient_name']) ??
    suggestions.patient.firstName ??
    scenario.name.slice(0, 40);
  const language = (profileString(profile, ['language', 'lang']) ?? 'en').toLowerCase().startsWith('es')
    ? 'es'
    : 'en';

  const caseContext = {
    ...suggestions.caseContext,
    source: STUDIO_PATIENT_SOURCE,
    scenarioCardId: scenario.cardId,
    profileId: scenario.profileId,
    dischargeInstructions: dischargeText,
  };

  const patient = await deps.createPatient({
    phone: STUDIO_PLACEHOLDER_PHONE,
    firstName,
    lastName: 'Studio',
    language,
    organizationId: org.id,
    // Protocol parity with a CTP enrollment / the reset-test-patient script:
    // an HF patient in post-acute follow-up who has consented. `conditionRoute`
    // is the switch resolveVoiceProtocol reads — left unset it defaults to
    // 'general', which ED_DISCHARGE_PROTOCOL_ENABLED turns into the ED
    // discharge protocol instead of the HF cascade.
    conditionRoute: isEdStudioScenario(scenario) ? 'general' : 'hf',
    ...(isEdStudioScenario(scenario)
      ? { edDiagnosis: profileString(profile, ['ed_diagnosis_key']) ?? null }
      : {}),
    diseasePhase: suggestions.caseContext.diseasePhase ?? 'post-acute-followup',
    consentedAt: now,
    dischargeDate,
    baselineWeightLbs: suggestions.patient.baselineWeightLbs ?? null,
    baselineWeightAsOf: suggestions.patient.baselineWeightLbs ? dischargeDate : null,
    baselineWeightSource: suggestions.patient.baselineWeightLbs ? 'discharge_summary' : null,
    caseContext: JSON.stringify(caseContext),
  } as NewPatient);

  // The HF profile row enrollment writes (fluid/sodium targets, NYHA, LVEF…):
  // the fluid teaching beat and the weight/fluid agenda read it on the call.
  //
  // Two sources, deliberately layered. The profile ROW carries who the patient
  // is — lives alone, no scale at home, weighs once a week, misses doses on
  // pill burden, bedbound, marginal health literacy — none of which appears in
  // a discharge document and all of which a reviewer recognises the scenario
  // by. The parsed discharge summary carries what the hospital decided. The
  // document goes ON TOP: where both speak (LVEF, comorbidities, narrative),
  // the discharge summary is the clinical record and wins.
  const hfProfile = {
    ...studioHfProfileFieldsFromRow(profile),
    ...suggestions.hfProfile,
    primaryLanguage: language === 'es' ? 'Spanish' : 'English',
  } as Partial<Omit<HfPatientProfile, 'patientId' | 'createdAt' | 'updatedAt'>>;
  try {
    await deps.upsertHfProfile(patient.id, hfProfile);
  } catch (error) {
    logger.warn('Studio patient HF profile upsert failed; continuing', {
      patientId: patient.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  await deps.syncDischargeMedications(patient.id);
  await deps.setScenarioPatient(scenario.id, patient.id);
  return patient;
}

export interface ScenarioProtocolState {
  protocol: Pick<PatientProtocol, 'id' | 'status' | 'templateId' | 'startDate'>;
  template: ProtocolTemplate;
  touchpoints: ProtocolTouchpoint[];
  /** True when this tap enrolled the patient; false when the cascade already existed. */
  created: boolean;
}

/**
 * Make sure the studio patient is on the SAME protocol a CTP patient gets at
 * enrollment (`hf_postdischarge_standard`), started on the discharge date so
 * the cascade's day numbering matches days since discharge — then cancel every
 * pending touchpoint on it. The protocol row stays ACTIVE (that is what the
 * call reads for day numbering / memory / cadence), but nothing is ever dialed
 * automatically: the studio patient's phone is a placeholder, and the reviewer
 * is reached only through the explicit per-call override.
 *
 * Returns null when the preset is not seeded/active (the call still goes out,
 * as it did before — but that is a seed problem worth fixing:
 * scripts/seed-protocol-presets.ts).
 */
export async function ensureScenarioProtocol(
  patient: Pick<Patient, 'id' | 'dischargeDate' | 'language'>,
  deps: StudioCallDeps,
  options: { assignedBy: string | null; now?: Date; ed?: boolean } = { assignedBy: null }
): Promise<ScenarioProtocolState | null> {
  let template: ProtocolTemplate | null = null;
  if (options.ed) {
    for (const key of STUDIO_ED_PROTOCOL_PRESET_KEYS) {
      const candidate = await deps.findTemplateByPresetKey(key);
      if (candidate && candidate.isActive !== false) {
        template = candidate;
        break;
      }
    }
  } else {
    template = await deps.findTemplateByPresetKey(STUDIO_PROTOCOL_PRESET_KEY);
  }
  if (!template || template.isActive === false) {
    logger.warn('Clinical Studio protocol preset missing or inactive; call runs without a protocol', {
      presetKey: options.ed ? STUDIO_ED_PROTOCOL_PRESET_KEYS.join('|') : STUDIO_PROTOCOL_PRESET_KEY,
    });
    return null;
  }
  const withTouchpoints = await deps.findTemplateWithTouchpoints(template.id);
  if (!withTouchpoints) return null;

  const now = options.now ?? (deps.now ?? (() => new Date()))();
  const existing = (await deps.listPatientProtocols(patient.id)).find(
    (protocol) => protocol.templateId === template.id && protocol.status === 'active'
  );
  let protocol = existing ?? null;
  let created = false;
  if (!protocol) {
    // Same shape the assign route writes; start = discharge date (honoured
    // as-is, like an explicit startDate) so today is "day N since discharge".
    const startDate = patient.dischargeDate ? new Date(patient.dischargeDate) : now;
    protocol = await deps.createPatientProtocol({
      patientId: patient.id,
      templateId: template.id,
      startDate,
      status: 'active',
      language: (patient.language as 'en' | 'es' | null) ?? 'en',
      caregiverMode: withTouchpoints.template.caregiverMode ?? null,
      assignedBy: options.assignedBy,
      anchorType: 'manual',
      anchorDate: null,
      anchorConfirmed: false,
      anchorConfirmedBy: null,
      triggerSource: STUDIO_PROTOCOL_TRIGGER_SOURCE,
    } as NewPatientProtocol);
    await deps.scheduleTemplateTouchpoints(
      protocol.id,
      startDate,
      withTouchpoints.template,
      withTouchpoints.touchpoints
    );
    created = true;
  }

  // Silence the cascade: pending touchpoints → cancelled, row stays active.
  // ONE future call is deliberately spared — see keepNextFutureCall.
  await cancelPendingTouchpoints(protocol.id, deps, now, withTouchpoints.touchpoints);

  return { protocol, template: withTouchpoints.template, touchpoints: withTouchpoints.touchpoints, created };
}

/**
 * The one pending call the studio keeps alive: the earliest primary CALL
 * scheduled in the FUTURE.
 *
 * Why keep anything at all — the wrap-up next-call beat ("your next call is
 * Thursday morning; does that time work?") and `set_next_call_time` both read
 * a *pending* touchpoint (`findNextPendingCallTouchpointForPatient`). Cancel
 * every row and that whole block silently vanishes from the prompt, so a
 * reviewer can neither hear nor score the ask. The protocol row staying
 * `active` is not enough — the query is on the touchpoints.
 *
 * Why this stays quiet — the scheduler only fires a touchpoint once
 * `scheduledAt <= now` (`findDueTouchpoints`, bounded below by
 * SCHEDULER_MAX_OVERDUE_MINUTES). "In the future" alone was not enough: a
 * fresh patient's next call can be minutes away, and it fired during the
 * review session. So only a call at least STUDIO_SPARED_CALL_MIN_LEAD_MS
 * ahead is spared; nearer ones are cancelled with everything already due.
 */
export function keepNextFutureCall(
  scheduled: Array<Pick<ScheduledProtocolTouchpoint, 'id' | 'status' | 'scheduledAt' | 'touchpointId'>>,
  templateTouchpoints: Array<{ id: string; channel: string | null }>,
  now: Date
): string | null {
  // `channel` lives on the template touchpoint, not the materialized row.
  const callTouchpointIds = new Set(
    templateTouchpoints.filter((tp) => tp.channel === 'call').map((tp) => tp.id)
  );
  const future = scheduled
    .filter(
      (tp) =>
        tp.status === 'pending' &&
        tp.touchpointId != null &&
        callTouchpointIds.has(tp.touchpointId) &&
        tp.scheduledAt != null
    )
    .map((tp) => ({ id: tp.id, at: new Date(tp.scheduledAt).getTime() }))
    .filter(
      (tp) => Number.isFinite(tp.at) && tp.at - now.getTime() >= STUDIO_SPARED_CALL_MIN_LEAD_MS
    )
    .sort((a, b) => a.at - b.at);
  return future[0]?.id ?? null;
}

async function cancelPendingTouchpoints(
  protocolId: string,
  deps: StudioCallDeps,
  now: Date,
  templateTouchpoints: Array<{ id: string; channel: string | null }>
): Promise<number> {
  const touchpoints = await deps.listScheduledTouchpoints(protocolId);
  const keepId = keepNextFutureCall(touchpoints, templateTouchpoints, now);
  let cancelled = 0;
  for (const touchpoint of touchpoints) {
    if (touchpoint.status === 'pending' && touchpoint.id !== keepId) {
      await deps.cancelTouchpointIfPending(touchpoint.id);
      cancelled += 1;
    }
  }
  return cancelled;
}

/**
 * Silence every OTHER active/paused protocol on the patient (ad-hoc rows a
 * previous call booked, anything left from an older tap): cancelled outright,
 * pending touchpoints included. The studio cascade itself is never cancelled
 * here — ensureScenarioProtocol keeps it active and silences its dials.
 */
export async function cancelScenarioPatientOutreach(
  patientId: string,
  deps: StudioCallDeps,
  keepProtocolId?: string | null
): Promise<number> {
  const protocols = await deps.listPatientProtocols(patientId);
  let cancelled = 0;
  for (const protocol of protocols) {
    if (protocol.id === keepProtocolId) continue;
    if (protocol.status === 'active' || protocol.status === 'paused') {
      await deps.cancelProtocol(protocol.id, 'clinical_studio_review_call');
      cancelled += 1;
    }
  }
  return cancelled;
}

/**
 * The cascade's call variant for today: the most recent primary CALL
 * touchpoint on or before the current protocol day (retries — rows gated on
 * an outcome or another touchpoint — are not calls the patient is scheduled
 * for). `undefined` for a base check-in, exactly as the test lab passes it
 * (`step.variant === 'base' ? undefined : step.variant`).
 */
export function resolveStudioCallVariant(
  state: Pick<ScenarioProtocolState, 'protocol' | 'touchpoints'> | null,
  now: Date
): string | undefined {
  if (!state) return undefined;
  const protocolDay = daysSinceDischarge(state.protocol.startDate, now);
  if (protocolDay == null) return undefined;
  const calls = state.touchpoints
    .filter(
      (tp) =>
        tp.channel === 'call' &&
        !tp.dependsOnTouchpointId &&
        !(Array.isArray(tp.runIfOutcomes) && tp.runIfOutcomes.length > 0) &&
        tp.dayOffset <= protocolDay
    )
    .sort((a, b) => b.dayOffset - a.dayOffset || (a.minuteOffset ?? 0) - (b.minuteOffset ?? 0));
  const today = calls[0];
  const variant = today?.callVariant?.trim();
  return variant && variant !== 'base' ? variant : undefined;
}

export interface StartReviewCallResult {
  reviewCall: ClinicalReviewCall;
  patientId: string;
  reused: boolean;
}

/**
 * The whole tap: patient → outreach cancelled → call launched → session
 * record stamped. A tap while a call for the same scenario is still in
 * flight returns that call instead of dialing again.
 */
export async function startClinicalReviewCall(input: {
  scenario: EvalScenario;
  reviewerUserId: string | null;
  reviewerLabel: string;
  reviewerPhone: string;
  /** The named session this call belongs to (0101); null outside a session. */
  studioSessionId?: string | null;
  deps: StudioCallDeps;
}): Promise<StartReviewCallResult> {
  const { scenario, deps } = input;
  const now = (deps.now ?? (() => new Date()))();

  // Scoped to THIS reviewer (the route passes their id): the guard exists to
  // stop one person double-tapping, not to hand them somebody else's call.
  // Unscoped, Nadine tapping S08 while Royi's S08 call was ringing returned
  // HIS call as `reused` and never dialed her.
  const recent = await deps.listRecentReviewCalls(20);
  const inFlight = recent.find(
    (call) =>
      call.scenarioId === scenario.id &&
      call.status === 'in_progress' &&
      now.getTime() - new Date(call.createdAt).getTime() < STUDIO_DUPLICATE_CALL_WINDOW_MS
  );
  if (inFlight) {
    return { reviewCall: inFlight, patientId: inFlight.patientId ?? '', reused: true };
  }

  const patient = await ensureScenarioPatient(scenario, deps, {
    fresh: studioFreshPatientPerCall(),
  });
  // Same protocol as a CTP enrollment, dials silenced; everything else cancelled.
  const edScenario = isEdStudioScenario(scenario);
  const protocolState = await ensureScenarioProtocol(patient, deps, {
    assignedBy: input.reviewerUserId,
    now,
    ed: edScenario,
  });
  const outreachCancelled = await cancelScenarioPatientOutreach(
    patient.id,
    deps,
    protocolState?.protocol.id ?? null
  );
  if (protocolState?.created || outreachCancelled > 0) {
    logger.info('Studio patient protocol prepared before review call', {
      patientId: patient.id,
      presetKey: STUDIO_PROTOCOL_PRESET_KEY,
      enrolledNow: Boolean(protocolState?.created),
      otherProtocolsCancelled: outreachCancelled,
    });
  }
  const callVariant = edScenario ? edStudioCallVariant(scenario) : resolveStudioCallVariant(protocolState, now);

  const reviewCall = await deps.createReviewCall({
    scenarioId: scenario.id,
    patientId: patient.id,
    requestedByUserId: input.reviewerUserId,
    dialedPhone: input.reviewerPhone,
    rubricVersion: await deps.activeRubricVersion(),
    gitSha: resolveStudioGitSha(),
    studioSessionId: input.studioSessionId ?? null,
    status: 'in_progress',
  });

  try {
    const launched = await deps.launchCall({
      patientId: patient.id,
      phoneNumber: input.reviewerPhone,
      initiatedBy: `clinical_studio:${input.reviewerLabel}`,
      ...(callVariant ? { callVariant } : {}),
    });
    await deps.updateReviewCall(reviewCall.id, {
      streamingSessionId: launched.sessionId,
      callSid: launched.callSid,
    });
    return {
      reviewCall: {
        ...reviewCall,
        streamingSessionId: launched.sessionId,
        callSid: launched.callSid,
      },
      patientId: patient.id,
      reused: false,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await deps.updateReviewCall(reviewCall.id, { status: 'failed', error: message });
    throw error;
  }
}
