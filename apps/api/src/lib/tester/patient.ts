/**
 * Tester workflow: the synthetic patient a tester plays.
 *
 * Built the way Clinical Studio builds a review patient (same org, same
 * `caseContext.source` marker, the same placeholder phone, the same protocol
 * writes), so every studio safety rule applies without a new hook:
 *
 *   - an escalation on the call pages only TEST_PAGE_RECIPIENTS, never a real
 *     clinician (`testPatient: true` and the clinical-studio org);
 *   - the identity gate is skipped;
 *   - the patient's own number is Twilio's reserved test line, so nothing the
 *     scheduler or a post-call job sends can reach a real phone. The tester is
 *     reached only by the explicit dial target of a Start press.
 *
 * The chart is written the way an ED enrollment with scanned papers ends up:
 * the patient is created with the suggested case context, the discharge
 * medicines are synced into rows, then the parse (with its page-checked paper
 * facts) is applied through the shared chart write.
 *
 * Unlike a studio patient, a tester patient is kept across both calls: the
 * teach-back ledger, the call note and the memory from call 1 are what make
 * call 2 a real follow-up.
 *
 * Dec 16, 2026: a heart failure (HF) run builds an HF patient the way Clinical
 * Studio does (clinical-studio-call.ts): `conditionRoute 'hf'`, the HF profile
 * row from the Clinical Studio profile plus the parse, the discharge weight as
 * the baseline, medication rows. It runs on `hf_postdischarge_standard`; the
 * two tester steps are the Day 0 onboarding and Day 2 fill-check calls, and
 * every other touchpoint (heads-up texts, retries, later days) is cancelled.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import { CLINICAL_STUDIO_PATIENT_SOURCE } from '../../../../../packages/storage/src/lib/clinical-studio-patient';
import type {
  HfPatientProfile,
  NewPatient,
  NewPatientProtocol,
  Patient,
  PatientProtocol,
  ProtocolTemplate,
  ProtocolTouchpoint,
  ScheduledProtocolTouchpoint,
} from '../../../../../packages/storage/src/schema';
import type { DischargeSummaryParsed, DischargeAutofillSuggestions } from '../discharge-parser';
import { buildDischargeAutofillSuggestions } from '../discharge-parser';
import { splitTextIntoPages } from '../paper-facts/extract';
import { verifyPaperFacts } from '../../../../../packages/triage/src/paper-facts/verify';
import { isPaperFactsEnabled } from '../../../../../packages/triage/src/paper-facts/settings';
import { studioHfProfileFieldsFromRow } from '../../../../../packages/storage/src/lib/clinical-studio-profile-fields';
import { buildTesterCase, type TesterCase } from './case';
import type { TesterProgram } from './catalog';

const logger = createLogger('tester-workflow');

/** Same org and placeholder line as Clinical Studio (mirrored; a test pins them equal). */
export const TESTER_ORG_SLUG = 'clinical-studio';
export const TESTER_ORG_NAME = 'Clinical Studio';
export const TESTER_PLACEHOLDER_PHONE = '+15005550100';

/** The preset both calls come from: the in-ED session and the Day 2 check-in. */
export const TESTER_PROTOCOL_PRESET_KEY = 'ed_teachback_7day';
export const TESTER_PROTOCOL_TRIGGER_SOURCE = 'tester_workflow';

/** The protocol step each tester call runs as. */
export const TESTER_STEP_PURPOSES = {
  teach_back: 'ed_teachback_session',
  follow_up: 'ed_day2_checkin_call',
} as const;

/** Dec 16, 2026: the HF preset, and its two calls the tester runs (the same in every tier). */
export const TESTER_HF_PROTOCOL_PRESET_KEY = 'hf_postdischarge_standard';
export const TESTER_HF_STEP_PURPOSES = {
  teach_back: 'hf_standard_d0_call',
  follow_up: 'hf_standard_d2_call',
} as const;

export function testerPresetKeyFor(program: TesterProgram): string {
  return program === 'hf' ? TESTER_HF_PROTOCOL_PRESET_KEY : TESTER_PROTOCOL_PRESET_KEY;
}

export class TesterSetupError extends Error {
  constructor(
    public readonly code: 'preset_missing' | 'step_missing',
    message: string
  ) {
    super(message);
    this.name = 'TesterSetupError';
  }
}

export interface TesterPatientDeps {
  findOrgBySlug(slug: string): Promise<{ id: string } | null>;
  createOrg(name: string, slug: string): Promise<{ id: string }>;
  createPatient(data: NewPatient): Promise<Patient>;
  findPatientById(id: string): Promise<Patient | null>;
  syncDischargeMedications(patientId: string): Promise<unknown>;
  /** The shared chart write (applyParsedDischargeSummary) with the upload's bucket rules. */
  applyDischargeParse(input: {
    patient: Patient;
    parsed: DischargeSummaryParsed;
    suggestions: DischargeAutofillSuggestions;
  }): Promise<void>;
  /** Best effort: the paper medicine names go to the medicine database gather. */
  gatherPaperMedicines?(parsed: DischargeSummaryParsed, patient: Patient): void;
  /** HF runs: the Clinical Studio profile row (eval/profiles/hf_profiles_v1.json). */
  loadHfProfileRow?(profileId: string): Record<string, unknown> | null;
  /** HF runs: the HF profile row enrollment writes (fluid target, NYHA, LVEF...). */
  upsertHfProfile?(
    patientId: string,
    data: Partial<Omit<HfPatientProfile, 'patientId' | 'createdAt' | 'updatedAt'>>
  ): Promise<unknown>;
  findTemplateByPresetKey(presetKey: string): Promise<ProtocolTemplate | null>;
  findTemplateWithTouchpoints(
    templateId: string
  ): Promise<{ template: ProtocolTemplate; touchpoints: ProtocolTouchpoint[] } | null>;
  createPatientProtocol(data: NewPatientProtocol): Promise<PatientProtocol>;
  scheduleTemplateTouchpoints(
    patientProtocolId: string,
    startDate: Date,
    template: ProtocolTemplate,
    touchpoints: ProtocolTouchpoint[]
  ): Promise<ScheduledProtocolTouchpoint[]>;
  listScheduledTouchpoints(patientProtocolId: string): Promise<ScheduledProtocolTouchpoint[]>;
  cancelTouchpointIfPending(touchpointId: string): Promise<unknown>;
  parkTouchpoint(touchpointId: string): Promise<boolean>;
}

export interface TesterPatientResult {
  patient: Patient;
  patientProtocolId: string;
  testerCase: TesterCase;
  /** Scheduled row id per step. */
  stepTouchpointIds: { teach_back: string; follow_up: string };
}

function snapshotPurpose(row: Pick<ScheduledProtocolTouchpoint, 'definitionSnapshot'>): string {
  const snapshot = row.definitionSnapshot as { purpose?: unknown } | null | undefined;
  return typeof snapshot?.purpose === 'string' ? snapshot.purpose.trim() : '';
}

/**
 * The scheduled row of each tester step on a protocol, by its purpose. A run's
 * protocol is either the ED preset or the HF one, never both, so the ED
 * purposes are looked for first and the HF ones otherwise.
 */
export function findStepTouchpoints(
  rows: Array<Pick<ScheduledProtocolTouchpoint, 'id' | 'definitionSnapshot' | 'status'>>
): { teach_back: string | null; follow_up: string | null } {
  const pick = (purpose: string) => rows.find((row) => snapshotPurpose(row) === purpose)?.id ?? null;
  return {
    teach_back: pick(TESTER_STEP_PURPOSES.teach_back) ?? pick(TESTER_HF_STEP_PURPOSES.teach_back),
    follow_up: pick(TESTER_STEP_PURPOSES.follow_up) ?? pick(TESTER_HF_STEP_PURPOSES.follow_up),
  };
}

/**
 * The parse to apply: the authored parse plus the paper facts the real page
 * check keeps from the case's own pages. With PAPER_FACTS off, no paper facts.
 */
export function testerDischargeParse(testerCase: TesterCase, now: Date): DischargeSummaryParsed {
  if (!isPaperFactsEnabled()) return testerCase.parsed;
  const facts = verifyPaperFacts(testerCase.paperFactCandidates, splitTextIntoPages(testerCase.rawText), {
    readAt: now.toISOString(),
    source: 'upload',
    patientPhones: [TESTER_PLACEHOLDER_PHONE],
  });
  return facts ? { ...testerCase.parsed, paperFacts: facts } : testerCase.parsed;
}

async function ensureTesterOrg(deps: TesterPatientDeps): Promise<{ id: string }> {
  const existing = await deps.findOrgBySlug(TESTER_ORG_SLUG);
  if (existing) return existing;
  return deps.createOrg(TESTER_ORG_NAME, TESTER_ORG_SLUG);
}

/**
 * Create the tester's patient, chart and protocol. Fails closed when the
 * preset is not seeded: a tester call without its protocol step would run
 * without teach-back scores or the Day 2 plan, which is not the product.
 */
export async function createTesterPatient(
  input: { testerSessionId: string; caseKey: string; firstName: string; lastName: string | null; now: Date },
  deps: TesterPatientDeps
): Promise<TesterPatientResult> {
  const { now } = input;

  const testerCase = buildTesterCase({ caseKey: input.caseKey, firstName: input.firstName, lastName: input.lastName, visitDate: now });
  const program = testerCase.program;
  const presetKey = testerPresetKeyFor(program);
  const template = await deps.findTemplateByPresetKey(presetKey);
  const withTouchpoints = template && template.isActive !== false ? await deps.findTemplateWithTouchpoints(template.id) : null;
  if (!withTouchpoints) {
    throw new TesterSetupError('preset_missing', `Protocol preset ${presetKey} is not seeded or not active`);
  }

  const org = await ensureTesterOrg(deps);
  const parsed = program === 'hf' ? testerCase.parsed : testerDischargeParse(testerCase, now);
  // The scan's options: no phone backfill, no raw first-paragraph narrative.
  const suggestions = buildDischargeAutofillSuggestions(parsed, {
    followUpPhoneBackfill: false,
    rawNarrativeFallback: false,
  });

  const [lastNameFromCase] = testerCase.patientName.split(' ').slice(1);
  const caseContext = {
    ...suggestions.caseContext,
    source: CLINICAL_STUDIO_PATIENT_SOURCE,
    testPatient: true,
    testerWorkflow: true,
    testerSessionId: input.testerSessionId,
    testerCaseKey: testerCase.key,
    // HF: what Clinical Studio stores (the papers' text and the profile id).
    ...(program === 'hf' ? { dischargeInstructions: testerCase.rawText, profileId: testerCase.hfProfileId } : {}),
  };

  const created = await deps.createPatient({
    phone: TESTER_PLACEHOLDER_PHONE,
    firstName: input.firstName,
    lastName: input.lastName?.trim() || lastNameFromCase || 'Tester',
    language: 'en',
    organizationId: org.id,
    conditionRoute: program === 'hf' ? 'hf' : 'general',
    edDiagnosis: testerCase.edDiagnosis,
    diseasePhase: 'post-acute-followup',
    consentedAt: now,
    dischargeDate: now,
    ...(program === 'hf'
      ? {
          baselineWeightLbs: suggestions.patient.baselineWeightLbs ?? null,
          baselineWeightAsOf: suggestions.patient.baselineWeightLbs ? now : null,
          baselineWeightSource: suggestions.patient.baselineWeightLbs ? 'discharge_summary' : null,
        }
      : {}),
    caseContext: JSON.stringify(caseContext),
  } as NewPatient);

  if (program === 'hf') {
    // Clinical Studio's layering: the profile row says who the patient is, the
    // papers say what the hospital decided and win where both speak.
    const row = testerCase.hfProfileId ? (deps.loadHfProfileRow?.(testerCase.hfProfileId) ?? null) : null;
    const hfProfile = {
      ...studioHfProfileFieldsFromRow(row),
      ...suggestions.hfProfile,
      primaryLanguage: 'English',
    } as Partial<Omit<HfPatientProfile, 'patientId' | 'createdAt' | 'updatedAt'>>;
    try {
      await deps.upsertHfProfile?.(created.id, hfProfile);
    } catch (error) {
      logger.warn('Tester HF profile upsert failed; continuing', {
        patientId: created.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  try {
    await deps.syncDischargeMedications(created.id);
  } catch (error) {
    logger.warn('Tester patient medication sync failed; continuing', {
      patientId: created.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  if (program === 'ed') {
    await deps.applyDischargeParse({ patient: created, parsed, suggestions });
    try {
      deps.gatherPaperMedicines?.(parsed, created);
    } catch {
      // Never fails sign-up.
    }
  }

  const protocol = await deps.createPatientProtocol({
    patientId: created.id,
    templateId: withTouchpoints.template.id,
    startDate: now,
    status: 'active',
    language: 'en',
    caregiverMode: withTouchpoints.template.caregiverMode ?? null,
    assignedBy: null,
    anchorType: 'manual',
    anchorDate: null,
    anchorConfirmed: false,
    anchorConfirmedBy: null,
    triggerSource: TESTER_PROTOCOL_TRIGGER_SOURCE,
  } as NewPatientProtocol);
  await deps.scheduleTemplateTouchpoints(protocol.id, now, withTouchpoints.template, withTouchpoints.touchpoints);

  // Silence the schedule: the two steps the tester runs are held, everything
  // else pending is cancelled. Nothing is ever dialed or texted automatically.
  const rows = await deps.listScheduledTouchpoints(protocol.id);
  const steps = findStepTouchpoints(rows);
  if (!steps.teach_back || !steps.follow_up) {
    throw new TesterSetupError('step_missing', `Preset ${presetKey} is missing a tester step`);
  }
  for (const row of rows) {
    if (row.status !== 'pending') continue;
    if (row.id === steps.teach_back || row.id === steps.follow_up) {
      await deps.parkTouchpoint(row.id);
    } else {
      await deps.cancelTouchpointIfPending(row.id);
    }
  }

  const patient = (await deps.findPatientById(created.id)) ?? created;
  logger.info('Tester patient created', {
    callflowEvent: 'tester.patient_created',
    testerSessionId: input.testerSessionId,
    patientId: patient.id,
    patientProtocolId: protocol.id,
    program,
    hasPaperFacts: Boolean(parsed.paperFacts),
  });
  return {
    patient,
    patientProtocolId: protocol.id,
    testerCase,
    stepTouchpointIds: { teach_back: steps.teach_back, follow_up: steps.follow_up },
  };
}
