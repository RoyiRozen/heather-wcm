/**
 * Voice session enrichment: everything a phone call loads about the patient
 * before and just after Heather starts talking — the fast pass (identity of
 * the callee, call state, protocol, destination label, public and gated
 * session modules, the phase config) and the deferred pass (Memory V2 agenda,
 * HF profile, detailed medications, call agenda).
 *
 * MOVED VERBATIM out of `ws/realtime.ts` (2026-09-25) so the two phone engines
 * — the Realtime engine and the GPT-Live engine (`ws/live.ts`) — load a call
 * from ONE implementation. Before the move this was a private method pair on
 * `RealtimeVoiceServer`; a second copy for the live engine would have drifted
 * the first time someone added a module. The only edits are mechanical:
 * methods became functions, `this.x(` became `x(`, and `getInitialPhase()`
 * (which always returned INITIAL_VOICE_PHASE) was inlined.
 *
 * The logger keeps the `realtime-ws` name so existing log queries still match.
 */

import { createLogger } from '../../../../packages/common/src/logger';
import { buildTranscriptionHint, type TranscriptionHint } from '../asr/transcription-hint';
import {
  loadUpcomingAppointments,
  formatUpcomingAppointmentsBlock,
  voiceAppointmentsBlockOptions,
} from '../lib/appointments-context';
import {
  appendCaseContextHistoryFields,
  extractDateOfBirthFromCaseContext,
  patientRowFieldsForPromptContext,
  type PatientContext,
} from '../../../../packages/models/src/prompt-builder';
import { buildRecentContactBlock } from '../../../../packages/models/src/language-guidelines';
import { type CallAgenda, buildCallAgenda } from '../lib/voice-stage-context';
import { isWoundCareVoiceCall } from '../lib/wound-care/agenda';
import { loadCareLoopConversationContext } from '../../../../packages/triage/src/care-loop-tools';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { streamingSessionRepository } from '../../../../packages/storage/src/repositories/streaming-session-repository';
import { transcriptRepository } from '../../../../packages/storage/src/repositories/transcript-repository';
import { patientCallSummaryRepository } from '../../../../packages/storage/src/repositories/patient-call-summary-repository';
import type { Patient } from '../../../../packages/storage/src/db';
import {
  fetchHfProfile,
  extractHfProfileContext,
  fetchPatientMedicationsDetailed,
  formatDetailedMedications,
  mergePatientMedications,
  type HfProfileContextData,
} from '../lib/hf-profile-context';
import {
  buildCallVariantBlock,
  buildPerClassMedProbingBlock,
  daysSinceDischarge,
  isCallVariantModulesEnabled,
} from '../lib/call-variant-modules';
import {
  buildRealtimeAutoVoiceConfigSet,
  resolveVoiceProtocol,
  INITIAL_VOICE_PHASE,
  type VoiceProtocol,
  type VoiceEscalationMode,
  type VoiceConversationPhase,
  type VoicePhaseConfigSet,
} from '../lib/voice-phase-config';
import { resolveCaregiverPrimaryForSession, type CaregiverPrimaryContext } from '../lib/caregiver-primary-context';
import { isCallZeroVariant, buildCallZeroScript } from '../../../../packages/storage/src/lib/call-zero-touchpoint';
import {
  loadEscalationDestinationLabelForPatient,
  buildEscalationDestinationBlock,
  type DestinationLabel,
} from '../../../../packages/triage/src/escalation-destination-label';
import { resolveInboundCaller } from '../../../../packages/storage/src/lib/inbound-caller-resolution';
import { readContactTimingPrefs } from '../../../../packages/scheduler/src/scheduling-preferences';
import { buildEdDischargeContextForPatient } from '../lib/ed-discharge-context';
import { buildCallerFirstSessionBlock } from '../lib/voice-greeting-mode';
import { isClinicalStudioPatient } from '../../../../packages/storage/src/lib/clinical-studio-patient';
import { buildOutreachTimingPromptBlock } from '../../../../packages/scheduler/src/outreach-time-offer';
import { buildOpenEscalationsBlock } from '../../../../packages/triage/src/open-escalations-block';
import {
  buildCallAttemptMemory,
  buildOpeningInstruction,
  buildCurrentClockPromptBlock,
  buildNextScheduledCallPromptBlock,
} from '../../../../packages/triage/src/call-attempt-memory';
import { patientProtocolRepository } from '../../../../packages/storage/src/repositories/patient-protocol-repository';
import { callRubricRepository } from '../../../../packages/storage/src/repositories/call-rubric-repository';
import { DEFAULT_PATIENT_TIMEZONE } from '../../../../packages/storage/src/lib/local-time';
import { escalationRepository } from '../../../../packages/storage/src/repositories/escalation-repository';
import type { StructuredCallSummary } from '../../../../packages/storage/src/types/call-summary';
import { buildPatientMemoryAgenda } from '../../../../packages/triage/src/patient-memory-v2';
import { isLastCallSummaryEnabled } from '../../../../packages/triage/src/last-call-summary';
import type { DischargePaperFacts } from '../../../../packages/triage/src/paper-facts/types';
import type { EdWhereToGoInputs } from '../lib/where-to-go';
import type { VoiceCheckInputs } from '../lib/symptom-check/voice';
import { applyEdCallAgenda } from '../lib/ed-call-agenda';
import { caseContextForModel } from '../lib/paper-facts/read';
import { checkSymptomRealtimeTools } from '../lib/symptom-check/voice';
import { edCallGoalsFromGuidance } from '../lib/ed-call-goals';
import { edLaneHintOption } from '../asr/transcription-hint';
import { isDischargePhotoVoiceCall } from '../lib/voice-phase-config';
import { isDischargePhotosEnabled } from '../../../../packages/triage/src/discharge-photos/eligibility';
import { isEdWhereToGoEnabled } from '../../../../packages/triage/src/ed-pilot/settings';
import { loadDischargePhotoConversationContext } from '../lib/discharge-photos/context';
import { symptomCheckAssessAnswers } from '../lib/symptom-check/voice';
import type { EdDischargeContext } from '../lib/ed-discharge-protocol.draft';
import { WOUND_CARE_VARIANT } from '../../../../packages/storage/src/lib/call-zero-touchpoint';
import { buildEdVisitDateBlock } from '../lib/ed-call-time';
import { isFeatureEnabled } from '../lib/feature-flags';
import { minimalWhereToGoInputs } from '../lib/where-to-go';
import { resolveVoiceSymptomCheck } from '../lib/symptom-check/voice';
import { shiftNotesToSimulatedDays } from '../lib/ed-call-time';
import type { EdSinceLastCall } from '../lib/ed-discharge-protocol.draft';
import { devPatientTestingRepository } from '../../../../packages/storage/src/repositories/dev-patient-testing-repository';
import { isHfEdPortsForCall } from '../lib/hf-ed-ports';

const logger = createLogger('realtime-ws');

/** 'record' when the voice protocol came from a patient row, else 'default'. */
export type VoiceProtocolSource = 'record' | 'default';

/**
 * P0-3 (L6): which lane a session runs after an enrichment is applied. The
 * first lane resolved from the patient record wins; a defaulted 'hf' (no
 * patient row, or a missing field) never locks or overwrites the call. A
 * record-resolved disagreement keeps the first lane and is reported as a
 * mismatch. Shared by both phone engines; realtime.ts re-exports it for
 * ed-live-prompt-no-hf.test.ts.
 */
export function resolveSessionVoiceLane(
  current: { protocol?: VoiceProtocol; source?: VoiceProtocolSource },
  incoming: { protocol?: VoiceProtocol; source?: VoiceProtocolSource }
): { protocol: VoiceProtocol; source: VoiceProtocolSource; mismatch: boolean } {
  if (current.source === 'record' && current.protocol) {
    return {
      protocol: current.protocol,
      source: 'record',
      mismatch:
        incoming.source === 'record' &&
        incoming.protocol !== undefined &&
        incoming.protocol !== current.protocol,
    };
  }
  if (incoming.source === 'record' && incoming.protocol) {
    return { protocol: incoming.protocol, source: 'record', mismatch: false };
  }
  return { protocol: incoming.protocol ?? current.protocol ?? 'hf', source: 'default', mismatch: false };
}

export interface SessionEnrichmentData {
  patientId?: string;
  patientContextForPrompt?: PatientContext;
  patientContextForRouter?: {
    patientId: string;
    language?: string;
    caseContext?: string;
    firstName?: string;
    lastName?: string;
  };
  phaseConfig: VoicePhaseConfigSet;
  /** Protocol the phaseConfig was built for; threads onto sessionState. */
  voiceProtocol?: VoiceProtocol;
  /** P0-3: 'record' when voiceProtocol came from a patient row, else 'default'. */
  voiceProtocolSource?: VoiceProtocolSource;
  /**
   * Day-0 in-ED teach-back session (ED protocol + callVariant 'teach_back'):
   * the RA enrolled the patient in person seconds ago and started this call
   * from the enrollment screen, so the name/DOB identity gate is skipped for
   * THIS session only. Day-2/7 at-home calls and every HF call keep the gate.
   */
  edTeachBackSession?: boolean;
  /** ED_WHERE_TO_GO (WS-B): this call's where-to-go inputs (ED context builder). */
  edWhereToGo?: EdWhereToGoInputs;
  /**
   * PAPER_FACTS (program decision W3-5): the checked paper facts the ED context
   * already holds, handed to the router so lookup_medicine reads nothing more.
   * Absent on non-ED calls and charts without paper facts.
   */
  edPaperFacts?: DischargePaperFacts;
  /** FEATURE_SYMPTOM_CHECK (dark): absent with the flag off. */
  symptomCheck?: VoiceCheckInputs;
  /**
   * A Clinical Studio review call. The "patient" is a synthetic scenario row
   * in the clinical-studio org and the person on the line is the reviewer who
   * just tapped "Call me as this patient" while authenticated in the studio.
   * There is no PHI to protect and nobody whose identity could be confirmed —
   * the row's name is the SCENARIO TITLE ("Quiet call — nothing is wrong"),
   * so the gate cannot be satisfied at all: two failed attempts lock out and
   * force-end the call. Skipped for THIS session only; every real patient
   * call, in every org, keeps the gate.
   */
  clinicalStudioSession?: boolean;
  heatherEscalationMode: VoiceEscalationMode;
  realtimeAutoCallGuidance?: string;
  realtimeAutoSafeSessionInstructions?: string;
  /** Block 11: set when this call was placed to a primary-contact caregiver. */
  caregiverPrimary?: CaregiverPrimaryContext;
  /** Block 13: patient first name for the call-screening announcement. */
  patientFirstName?: string | null;
  /** Rendered call-variant module + per-class med probing blocks (doc 11 PR-3). */
  realtimeAutoSessionModules?: string;
  /** PHI-free modules (protocol variant, timing benchmark) — never identity-gated. */
  realtimeAutoPublicModules?: string;
  /**
   * HF_ED_PORTS (Dec 15, 2026): "now" for the HF compact patient summary, set only
   * on an HF call in a listed organization (the test patient's simulated clock).
   */
  hfPromptNow?: Date;
  /** Block 15 label — threaded onto sessionState for the ack dedupe. */
  escalationDestinationLabel?: DestinationLabel;
  /** Language pin + vocabulary bias forwarded to input audio transcription. */
  transcriptionHint?: TranscriptionHint;
  loadAssessmentWeightContext?: boolean;
  deferredContextPromise?: Promise<SessionEnrichmentData | undefined>;
  /** True from the patient's second voice check-in onward; drives the short returning opening. */
  isReturningCheckIn?: boolean;
  /**
   * Protocol checklist for this call. The phone path never initialized this, so
   * `topicStatuses` stayed empty and the end_conversation protocol-completion
   * gate could never be satisfied (pre-resolved topics were web-only).
   */
  callAgenda?: CallAgenda;
  /** FEATURE_DISCHARGE_PHOTOS: the call is on the photo voice lane (undefined when off). */
  dischargePhotosLane?: boolean;
  /** FEATURE_DISCHARGE_PHOTOS: the standing block from enrichment (undefined when off). */
  dischargePhotoBlock?: string;
}

export type PhaseConfigMetrics = Record<
  VoiceConversationPhase,
  { promptLength: number; toolCount: number }
>;

/** Block 18: what an unresolved inbound caller is told — org destination + office number. */
export async function buildInboundFallbackDetails(): Promise<{ destinationLabel: string; officePhone: string | null }> {
  try {
    const { resolveEscalationDestinationLabel } = await import(
      '../../../../packages/triage/src/escalation-destination-label'
    );
    const { getPilotOrgSlug } = await import('../lib/feature-flags');
    const { systemSettingsRepository } = await import(
      '../../../../packages/storage/src/repositories/system-settings-repository'
    );
    const label = resolveEscalationDestinationLabel({ orgSlug: getPilotOrgSlug() }).en;
    const officePhone = (await systemSettingsRepository.getEdFollowUpOfficePhone().catch(() => null)) || null;
    return { destinationLabel: label, officePhone };
  } catch {
    return { destinationLabel: 'your care team', officePhone: null };
  }
}

export function buildPromptWithCallState(options: {
  greetingAlreadySpoken: boolean;
  awaitingCallerFirstTurn: boolean;
  direction?: 'inbound' | 'outbound';
  patientDetails?: Patient;
  isReturningCheckIn?: boolean;
  /** Block 18: how the inbound caller id resolved. */
  inboundResolution?: 'single' | 'none' | 'multiple';
  inboundFallback?: { destinationLabel: string; officePhone: string | null };
  /** P0-3: the lane, resolved BEFORE this runs, so an ED call gets no CTP opening. */
  protocol?: VoiceProtocol;
}): string | undefined {
  let promptWithCallState = options.greetingAlreadySpoken
    ? `=== CALL STATE ===
The patient has already heard your introduction and first question before the realtime session connected.
Do not repeat the greeting.
Acknowledge the patient's answer briefly, then continue the Heather 2 check-in agenda conversationally.`
    : options.awaitingCallerFirstTurn
      ? buildCallerFirstSessionBlock('en', {
          isReturningCheckIn: options.isReturningCheckIn,
          // Block 13: the screening announcement names the patient by first name.
          patientFirstName: options.patientDetails?.firstName ?? null,
          ...(options.protocol === 'ed_discharge' ? { protocol: 'ed_discharge' as const } : {}),
        })
      : undefined;

  if (options.direction === 'inbound' && !options.patientDetails) {
    // Block 18: zero OR multiple matches → polite fallback that names the real
    // destination and the office number. No lookup-by-name over the phone (that
    // would mean confirming a stranger's PHI), no transfer.
    const dest = options.inboundFallback?.destinationLabel ?? 'your care team';
    const office = options.inboundFallback?.officePhone
      ? ` You can reach them directly at ${options.inboundFallback.officePhone.replace(/\D/g, '').split('').join(' ')}.`
      : '';
    const why =
      options.inboundResolution === 'multiple'
        ? "This number is on file for more than one person, so you cannot tell who is calling."
        : "This number is not on file.";
    const unknownCallerInstructions = `=== UNKNOWN CALLER (INBOUND) ===
${why} You do not know who this is and must not guess.
- Introduce yourself: "Hi, this is Heather, the care companion. I'm not able to match this number to a patient, so I can't discuss any medical details on this call."
- Say who to reach instead: "For anything about your care, please contact ${dest}.${office}"
- If they describe an emergency (chest pain, trouble breathing, fainting, confusion, choking), give the 9-1-1 instruction exactly as in the immediate criteria — that applies to anyone.
- Do NOT ask for a name and date of birth to look them up, do NOT confirm or deny that anyone is a patient, and do NOT transfer. Wrap up politely and call end_conversation.`;
    promptWithCallState = promptWithCallState
      ? `${promptWithCallState}\n\n${unknownCallerInstructions}`
      : unknownCallerInstructions;
  } else if (options.direction === 'inbound' && options.patientDetails) {
    // Greeting-precedence guard (paired with deferring enrichment behind the
    // inbound greeting turn). The memory agenda instructs Heather to check active
    // concerns; without this guard a known inbound caller can be met with a
    // symptom question and no greeting. Phrased to hold whether or not the
    // greeting has already been spoken by the time this enriched prompt applies.
    // Block 18: a lightweight CALLBACK session — the patient called Heather back.
    // Identity gate first (unchanged), then the callback opening; protocol
    // context and escalation rules are the same as any call. The care-team
    // summary must say it was inbound.
    const inboundGreetingGuard = `=== INBOUND CALLBACK (MANDATORY) ===
This is an inbound call the patient placed to YOU — they called Heather's number back. First run the identity check as usual (name and date of birth; no PHI before it passes). Once verified, open with exactly: "Hi, this is Heather — you called me back. What can I help with?" and let THEM set the agenda. Do not open with a symptom, weight or assessment question, and do not run the full scheduled check-in unless they want it; if they raise something clinical, the usual escalation rules apply exactly as on any call. In send_care_team_summary, state that this was an INBOUND call from the patient and what they called about.`;
    promptWithCallState = promptWithCallState
      ? `${promptWithCallState}\n\n${inboundGreetingGuard}`
      : inboundGreetingGuard;
  }

  return promptWithCallState;
}

export function buildRealtimeVoicePatientContext(
  patientDetails: Patient,
  options?: {
    memoryContext?: string;
    hfContext?: HfProfileContextData | null;
    medicationsTableMeds?: string[];
    medicationsDetailed?: PatientContext['medicationsDetailed'];
    lastCallSummary?: string;
    lastCallSummaryStructured?: StructuredCallSummary | null;
    /** Short re-entry vs full introduction, by the gap since the last call. */
    openingInstruction?: string;
  }
): PatientContext {
  const historyParts: string[] = [];
  let caseContextMeds: string[] = [];
  let caseContextRaw: string | undefined;
  let dateOfBirth: string | undefined;

  // Bounded continuity note from the previous call, surfaced up front so Heather can
  // acknowledge prior contact instead of denying it. Context only — never chart truth.
  // Shared with the dev test lab's next-call preview so the two cannot drift.
  if (options?.lastCallSummary?.trim()) {
    historyParts.push(
      buildRecentContactBlock(options.lastCallSummary, 'en', options.lastCallSummaryStructured)
    );
  }

  // How to open THIS call. A patient who spoke to Heather ten minutes ago must
  // not be introduced to her from scratch; one who last spoke days ago should be.
  if (options?.openingInstruction?.trim()) {
    historyParts.push(options.openingInstruction.trim());
  }

  if (patientDetails.caseContext) {
    try {
      const caseContext = JSON.parse(patientDetails.caseContext);
      caseContextRaw = JSON.stringify(caseContextForModel(caseContext), null, 2);
      caseContextMeds = caseContext.medications || [];
      dateOfBirth = extractDateOfBirthFromCaseContext(caseContext);
      if (caseContext.backgroundInfo) historyParts.push(caseContext.backgroundInfo);
      if (caseContext.socialContext)
        historyParts.push(`Social context: ${caseContext.socialContext}`);
      if (caseContext.familyInfo) historyParts.push(`Family: ${caseContext.familyInfo}`);
      if (caseContext.emotionalState)
        historyParts.push(`Emotional state: ${caseContext.emotionalState}`);
      if (caseContext.caseManagerNotes)
        historyParts.push(`Case manager notes: ${caseContext.caseManagerNotes}`);
      if (caseContext.diseasePhase) historyParts.push(`Disease phase: ${caseContext.diseasePhase}`);
      if (caseContext.ejectionFraction)
        historyParts.push(`Ejection fraction: ${caseContext.ejectionFraction}`);
      if (caseContext.keyConcerns?.length)
        historyParts.push(`Key concerns: ${caseContext.keyConcerns.join(', ')}`);
      if (caseContext.recentHospitalizations?.length) {
        const hospInfo = caseContext.recentHospitalizations
          .map((h: any) => `${h.date}: ${h.reason}`)
          .join('; ');
        historyParts.push(`Recent hospitalizations: ${hospInfo}`);
      }
      appendCaseContextHistoryFields(caseContext as Record<string, unknown>, historyParts);
    } catch (e) {
      logger.warn('Failed to parse patient case context for realtime voice', {
        patientId: patientDetails.id,
        error: (e as Error).message,
      });
    }
  }

  const hfContext = options?.hfContext ?? null;
  const medications = mergePatientMedications(
    patientDetails,
    options?.medicationsTableMeds || [],
    caseContextMeds,
    hfContext?.medications || []
  );

  if (hfContext?.clinicalSummary) {
    historyParts.push(`Clinical profile:\n${hfContext.clinicalSummary}`);
  }
  if (hfContext?.briefNarrative) {
    historyParts.push(`Patient narrative: ${hfContext.briefNarrative}`);
  }

  return {
    firstName: patientDetails.firstName || undefined,
    lastName: patientDetails.lastName || undefined,
    dateOfBirth,
    age: hfContext?.age,
    medications,
    medicationsDetailed: options?.medicationsDetailed,
    history: historyParts.join('\n\n') || 'No detailed history provided',
    condition: 'heart failure',
    patientMemoryContext: options?.memoryContext,
    rawDocument: caseContextRaw,
    hfClinicalSummary: hfContext?.clinicalSummary,
    hfSocialDeterminants: hfContext?.socialDeterminants,
    hfDischargeInstructions: hfContext?.dischargeInstructions,
    hfBriefNarrative: hfContext?.briefNarrative,
    hfFullProfileText: hfContext?.fullProfileText,
    ...patientRowFieldsForPromptContext(patientDetails),
  };
}

/**
 * True from the patient's second voice check-in onward.
 *
 * Counts transcripts that STARTED BEFORE NOW rather than every row, because the
 * in-flight call may or may not have its own transcript row yet depending on
 * where in setup we are — the old `length >= 2` check meant the answer differed
 * between the bootstrap path and enrichment for the same call. Excluding the
 * current call's row makes it "has this patient completed a voice call before?",
 * which is the actual question and gives the same answer from either caller.
 */
export async function resolveReturningCheckIn(patientId?: string | null): Promise<boolean> {
  if (!patientId) return false;
  try {
    // Existence check, not a fetch. This runs on the bootstrap path before
    // Heather's first word, and findByPatientIdAndChannel is SELECT * — it
    // would drag every prior transcript's message blob and stored prompt over
    // the wire just to answer a yes/no.
    return await transcriptRepository.hasTranscriptBefore(
      patientId,
      'voice',
      new Date(Date.now() - 5_000)
    );
  } catch (error) {
    // First-call greeting is the safe default: saying the full introduction to
    // a returning patient is mildly redundant; skipping it for someone who has
    // never met Heather leaves them with no idea who is calling.
    logger.warn('Could not resolve returning check-in state; using first-call greeting', {
      patientId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/** The patient's scheduling timezone (call rubric), default ET. */
export async function resolvePatientTimeZone(patientId: string): Promise<string> {
  try {
    const rubric = await callRubricRepository.findByPatientId(patientId);
    return rubric?.timezone || DEFAULT_PATIENT_TIMEZONE;
  } catch {
    return DEFAULT_PATIENT_TIMEZONE;
  }
}

/**
 * The "next scheduled call" session module: when the patient's next call is,
 * and the wrap-up prompt to tell them and offer to move it (set_next_call_time).
 * Best-effort — a lookup failure just drops the block.
 */
export async function buildNextScheduledCallBlock(
  patientId: string,
  timeZone: string,
  // Nov 9, 2026: the call's "now" (an ED test patient's simulated clock, else
  // real time), so "N days from now" counts from the simulated day.
  now: Date = new Date()
): Promise<string | null> {
  try {
    const next = await patientProtocolRepository.findNextPendingCallTouchpointForPatient(
      patientId,
      { excludeDispatched: true }
    );
    if (!next?.scheduledTouchpoint?.scheduledAt) return null;
    return buildNextScheduledCallPromptBlock(next.scheduledTouchpoint.scheduledAt, now, timeZone);
  } catch {
    return null;
  }
}

/**
 * 3.2 (2026-08-20): the early med-reconciliation day, in the PATIENT'S local
 * calendar (scheduling timezone from the call rubric, default ET). A missing
 * or unparseable discharge date falls back to the care protocol's start day,
 * so a patient enrolled without a discharge date still gets the early walk.
 */
export async function resolveMedWalkProtocolDay(
  patientId: string,
  dischargeDate: string | Date | null | undefined,
  knownTimeZone?: string,
  // HF_ED_PORTS (Dec 15, 2026): a test patient's simulated clock; omitted = real time.
  now: Date = new Date()
): Promise<number | null> {
  const timeZone = knownTimeZone ?? (await resolvePatientTimeZone(patientId));
  const fromDischarge = daysSinceDischarge(dischargeDate, now, timeZone);
  if (fromDischarge != null) return fromDischarge;
  try {
    const protocols = await patientProtocolRepository.findActiveByPatientId(patientId);
    const careProtocol = [...(protocols ?? [])].sort(
      (a, b) => new Date(a.startDate ?? 0).getTime() - new Date(b.startDate ?? 0).getTime()
    )[0];
    if (!careProtocol?.startDate) return null;
    return daysSinceDischarge(careProtocol.startDate, now, timeZone);
  } catch {
    return null;
  }
}

export function getPhaseConfigMetrics(phaseConfig: VoicePhaseConfigSet): PhaseConfigMetrics {
  return {
    greeting: {
      promptLength: phaseConfig.greeting.systemPrompt.length,
      toolCount: phaseConfig.greeting.realtimeTools.length,
    },
    assessment: {
      promptLength: phaseConfig.assessment.systemPrompt.length,
      toolCount: phaseConfig.assessment.realtimeTools.length,
    },
    behavioral: {
      promptLength: phaseConfig.behavioral.systemPrompt.length,
      toolCount: phaseConfig.behavioral.realtimeTools.length,
    },
    coaching: {
      promptLength: phaseConfig.coaching.systemPrompt.length,
      toolCount: phaseConfig.coaching.realtimeTools.length,
    },
    wrap_up: {
      promptLength: phaseConfig.wrap_up.systemPrompt.length,
      toolCount: phaseConfig.wrap_up.realtimeTools.length,
    },
  };
}

export async function buildSessionEnrichment(
  sessionId: string,
  patientId: string | null,
  callGuidance: string,
  greetingAlreadySpoken: boolean,
  awaitingCallerFirstTurn: boolean,
  callerPhone?: string,
  direction?: 'inbound' | 'outbound',
  heatherEscalationMode: VoiceEscalationMode = 'triage_tool',
  callVariant?: string,
  useDevPatientClock = false
): Promise<SessionEnrichmentData> {
  const enrichmentStart = Date.now();
  let patientLookupMs = 0;
  let resolvedPatientId = patientId ?? null;
  const initialLookupStart = Date.now();
  let patientDetails = resolvedPatientId
    ? await patientRepository.findById(resolvedPatientId)
    : undefined;
  patientLookupMs += Date.now() - initialLookupStart;

  // Block 18 (2026-08-18): an inbound caller is resolved by exact E.164-
  // normalized match against ACTIVE patients — one of single | none |
  // multiple — instead of a bare first-row phone lookup. The outcome shapes
  // the session below (callback session vs polite fallback).
  let inboundResolution: 'single' | 'none' | 'multiple' | undefined;
  if (!patientDetails && callerPhone) {
    const phoneLookupStart = Date.now();
    const resolution = await resolveInboundCaller(callerPhone);
    inboundResolution = resolution.outcome;
    patientDetails = resolution.patient ?? undefined;
    patientLookupMs += Date.now() - phoneLookupStart;
    resolvedPatientId = patientDetails?.id ?? null;

    if (resolvedPatientId) {
      try {
        await streamingSessionRepository.update(sessionId, { patientId: resolvedPatientId });
      } catch (error) {
        logger.warn('Failed to attach patient to streaming session during enrichment', {
          sessionId,
          patientId: resolvedPatientId,
          error: error instanceof Error ? error.message : 'Unknown error',
        });
      }
    }
  }

  let fullPatientContext: PatientContext | undefined;
  let patientContextForRouter: SessionEnrichmentData['patientContextForRouter'];
  let isReturningCheckIn = false;
  // Patient's clock (2026-08-20): resolved once and shared by the current-
  // time block, the last-call timestamps, and the med-walk day.
  let patientTimeZone = DEFAULT_PATIENT_TIMEZONE;

  if (patientDetails) {
    // Same resolver the bootstrap prompt used, so the two paths cannot disagree
    // about whether this is a first call — they did under the old row-count
    // check, which is how a returning patient still heard the full intro.
    isReturningCheckIn = await resolveReturningCheckIn(patientDetails.id);
    patientContextForRouter = {
      patientId: patientDetails.id,
      language: patientDetails.language ?? undefined,
      caseContext: patientDetails.caseContext ?? undefined,
      firstName: patientDetails.firstName ?? undefined,
      lastName: patientDetails.lastName ?? undefined,
    };

    // Bounded last-call continuity note, folded into the lean prompt so Heather has
    // it from her first words. One indexed read; flag-gated and off by default.
    let lastCallSummary: string | undefined;
    let lastCallSummaryStructured: StructuredCallSummary | null = null;
    /** Short re-entry vs full introduction, chosen by the gap since the last call. */
    let openingInstruction: string | undefined;
    patientTimeZone = await resolvePatientTimeZone(patientDetails.id);
    // 3.1 (2026-08-20): the med walk needs medicationsDetailed on the FAST
    // path too — it only loaded in deferred enrichment before, so the block
    // was absent until the mid-call rebuild (if it happened at all). One
    // indexed query, started here so it runs alongside the summary reads.
    const fastMedicationsDetailedPromise = fetchPatientMedicationsDetailed(
      patientDetails.id
    ).catch((error) => {
      logger.warn('Failed to load detailed medications on the fast path', {
        patientId: patientDetails.id,
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    });
    if (isLastCallSummaryEnabled()) {
      try {
        // Every note from today plus the day being rolled forward, not just the
        // single latest — a callback the patient asked for a few minutes ago is
        // the same day's conversation and must not restart it. The protocol read
        // rides along so "Day 2 · Call 2" matches the schedule's numbering; both
        // go out together to keep this one round-trip on the model's wait path.
        const [summaryRows, activeProtocols, patientEscalations] = await Promise.all([
          patientCallSummaryRepository.listByPatientId(patientDetails.id, 12),
          patientProtocolRepository
            .findActiveByPatientId(patientDetails.id)
            .catch(() => [] as Array<{ startDate?: Date | string | null }>),
          // Alerts raised on those calls. Without these a concern could be
          // raised, paged, and then absent from the very next conversation.
          escalationRepository
            .findByPatientId(patientDetails.id)
            .catch(() => [] as Array<{ transcriptId?: string | null }>),
        ]);
        // Day numbers count from the CARE protocol, never the ad-hoc one:
        // ad-hoc starts whenever the first one-off call was booked, so
        // counting from it puts today's call on some unrelated day. These rows
        // carry no template, so the care protocol is identified as the
        // earliest-starting one — ad-hoc is always created after enrolment.
        const careProtocol = [...(activeProtocols ?? [])].sort(
          (a, b) =>
            new Date(a.startDate ?? 0).getTime() - new Date(b.startDate ?? 0).getTime()
        )[0];
        const memory = buildCallAttemptMemory({
          rows: summaryRows,
          protocolStartDate: careProtocol?.startDate ?? null,
          timeZone: patientTimeZone,
          escalations: patientEscalations as Array<{
            transcriptId?: string | null;
            level?: string | null;
            promptType?: string | null;
            reason?: string | null;
          }>,
        });
        lastCallSummary = memory?.text ?? undefined;
        lastCallSummaryStructured = memory?.structured ?? null;
        openingInstruction = buildOpeningInstruction(memory) ?? undefined;
      } catch (error) {
        logger.warn('Failed to load last-call summary for realtime voice', {
          patientId: patientDetails.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    fullPatientContext = buildRealtimeVoicePatientContext(patientDetails, {
      lastCallSummary,
      lastCallSummaryStructured,
      openingInstruction,
      medicationsDetailed: await fastMedicationsDetailedPromise,
    });

    logger.info('Built fast patient context for realtime voice', {
      patientId: patientDetails.id,
      medicationCount: fullPatientContext.medications?.length || 0,
      historyLength: fullPatientContext.history?.length || 0,
    });
  }

  // Block 18: for an unresolved inbound caller the fallback names the org's
  // escalation destination + office number (no PHI — nothing patient-specific).
  const inboundFallback =
    direction === 'inbound' && !patientDetails
      ? await buildInboundFallbackDetails()
      : undefined;
  // ED pilot: resolve the protocol from the patient's conditionRoute and, when
  // this is an ED call, load the discharge facts + diagnosis module inputs.
  // resolveVoiceProtocol returns 'hf' for everyone until
  // ED_DISCHARGE_PROTOCOL_ENABLED is on, so this is inert by default.
  // Resolved BEFORE the call-state block (P0-3): its caller-first opening
  // follows the lane. The deferred path reuses this promptWithCallState.
  const voiceProtocol = resolveVoiceProtocol(patientDetails?.conditionRoute);
  const promptWithCallState = buildPromptWithCallState({
    greetingAlreadySpoken,
    awaitingCallerFirstTurn,
    direction,
    patientDetails,
    isReturningCheckIn,
    inboundResolution,
    inboundFallback,
    protocol: voiceProtocol,
  });

  const edDischarge = await withSinceLastCall(
    voiceProtocol === 'ed_discharge' && patientDetails?.id
      ? await buildEdDischargeContextForPatient(patientDetails.id)
      : undefined,
    isReturningCheckIn ? patientDetails?.id : undefined
  );

  // Block 11: was this call placed to a primary-contact caregiver? The session
  // row (set by the dial chokepoint) is the source of truth.
  const caregiverPrimary = await resolveCaregiverPrimaryForSession(sessionId, patientDetails);

  // Block 12: Call 0 renders its script from the patient's current contact
  // prefs (skips anything already recorded). It rides the safe session
  // context so the live rebuild keeps it after the caller speaks.
  const callZeroScript = isCallZeroVariant(callVariant)
    ? buildCallZeroScript('en', {
        existingPrefs: readContactTimingPrefs(patientDetails?.caseContext ?? null),
      })
    : undefined;
  // Block 15: name the real escalation destination for this patient.
  const escalationDestinationLabel = patientDetails?.id
    ? await loadEscalationDestinationLabelForPatient(patientDetails.id)
    : undefined;
  // P0-3 (ed-live-prompt-no-hf.test.ts covers this AND the deferred path —
  // they have drifted before): on the ED lane the block drops its CTP lines
  // (Kay / Jeanette) and, because an ED label names the emergency department,
  // waits behind the identity gate in the session modules below.
  const edLane = voiceProtocol === 'ed_discharge';
  const destinationBlock = escalationDestinationLabel
    ? edLane
      ? buildEscalationDestinationBlock('en', escalationDestinationLabel, {
          protocol: 'ed_discharge',
          ...(isEdWhereToGoEnabled() ? { whereToGo: true } : {}),
        })
      : buildEscalationDestinationBlock('en', escalationDestinationLabel)
    : undefined;
  const safeSessionInstructionsWithCallZero =
    [promptWithCallState, callZeroScript, edLane ? undefined : destinationBlock]
      .filter(Boolean)
      .join('\n\n') || undefined;

  // Oct 15, 2026: the at-home ED composite renders the touchpoint goals; HF
  // guidance on an ED call is dropped whole (ed-call-goals.ts). Logged once
  // here, marker name only, never the text.
  if (voiceProtocol === 'ed_discharge') {
    const edGoals = edCallGoalsFromGuidance(callGuidance);
    if (edGoals.droppedFor) {
      logger.warn('voice.ed.call_guidance_dropped', { sessionId, marker: edGoals.droppedFor });
    }
  }

  // Close the loop (FEATURE_CARE_LOOPS, dark): null unless the patient is on
  // the care-loops lane; flag-first, so a flag-off call does no lookup.
  const careLoopContext = await loadCareLoopConversationContext(resolvedPatientId, {
    channel: 'voice',
    language: patientDetails?.language,
    timeZone: patientTimeZone,
  });
  // FEATURE_DISCHARGE_PHOTOS (dark): flag-first, so a flag-off call awaits
  // nothing and every key below stays undefined. A call that can never carry
  // the lane (in-ED, wound care, caregiver, studio) does no lookup either.
  const photoContext =
    isDischargePhotosEnabled() &&
    isDischargePhotoVoiceCall({
      protocol: voiceProtocol,
      callVariant,
      woundCall: isWoundCareVoiceCall(callVariant, edDischarge?.woundCare),
      caregiverPrimary: Boolean(caregiverPrimary),
      clinicalStudio: isClinicalStudioPatient(patientDetails),
    })
      ? await loadDischargePhotoConversationContext(resolvedPatientId, {
          channel: 'voice',
          language: patientDetails?.language,
          timeZone: patientTimeZone,
        })
      : null;
  const dischargePhotosLane = photoContext !== null;
  const symptomCheckPlan = await resolveCallSymptomCheck({
    patient: patientDetails,
    voiceProtocol,
    callVariant,
    studio: isClinicalStudioPatient(patientDetails),
    edDischarge,
    whereToGo: edWhereToGoForSession(voiceProtocol, callVariant, edDischarge),
  });
  const phaseConfig = buildRealtimeAutoVoiceConfigSet({
    language: 'en',
    patientContext: fullPatientContext,
    callGuidance,
    safeSessionInstructions: promptWithCallState,
    patientCaseContext: patientDetails?.caseContext ?? null,
    skipIdentityGate: isClinicalStudioPatient(patientDetails),
    escalationDestinationLabel,
    caregiverPrimary,
    escalationMode: heatherEscalationMode,
    waitForCallerFirst: awaitingCallerFirstTurn,
    toolSet: 'heather_2',
    toolDescriptionProfile: 'heather_2',
    callVariant,
    isReturningCheckIn,
    protocol: voiceProtocol,
    edDischargeContext: edDischarge?.context,
    edDiagnosis: edDischarge?.diagnosis,
    edGenericModule: edDischarge?.genericModule,
    edKnowledge: edDischarge?.edKnowledge,
    edTeachBackV2: edDischarge?.teachBackV2,
    edTeachBackV3: edDischarge?.teachBackV3,
    edWhereToGo: edDischarge?.whereToGo,
    edTransitionsLane: edDischarge?.onTransitionsLane,
    purpose: edDischarge?.touchpointPurpose,
    patientAgeYears: edDischarge?.patientAgeYears,
    teachBackHistory: edDischarge?.teachBackHistory,
    careLoopsLane: Boolean(careLoopContext),
    woundCare: edDischarge?.woundCare,
    ...(dischargePhotosLane ? { dischargePhotosLane: true } : {}),
    ...(symptomCheckPlan
      ? {
          symptomCheckTools: checkSymptomRealtimeTools(symptomCheckPlan),
          symptomCheckAssessAnswers: symptomCheckAssessAnswers(symptomCheckPlan),
        }
      : {}),
  });

  // Doc 11 PR-3: render the variant module + per-class med probing once and
  // keep them on the session so per-turn instruction rebuilds retain them.
  // The outreach-timing reference rides along unconditionally (it is not part
  // of the variant experiment) so Heather can offer a concrete window whenever
  // a callback or a scheduled text comes up.
  // resolve_escalation needs ids, and nothing else in the prompt carries them.
  const openEscalationsBlock = resolvedPatientId
    ? await buildOpenEscalationsBlock(resolvedPatientId, 'en')
    : undefined;

  // Split by whether the block contains PATIENT DATA, not by convenience.
  //
  // Everything used to go in one bucket that applyLiveSessionConfig withholds
  // until identityVerified. The identity gate exists to keep PHI from the model
  // before the caller is confirmed — but a call-variant module is protocol
  // structure ("confirm zone knowledge using the overnight weight-gain
  // scenario") and the timing benchmark is a population average, neither of
  // which is PHI. Withholding them meant that on 2026-07-31 the Day 0 and Day 3
  // checkpoints ran a generic check-in: Heather never called
  // verify_patient_identity, so identityVerified stayed false and their modules
  // were never in the prompt at all.
  // Nov 4, 2026: an ED simulated-time test call runs on the simulated clock.
  // HF_ED_PORTS (Dec 15, 2026): so does an HF call in a listed organization (the
  // /try and Clinical Studio test patients), which also carries the earlier-call
  // notes below. Every other HF call is unchanged.
  const hfEdPorts =
    !edLane && resolvedPatientId
      ? await isHfEdPortsForCall({ patientId: resolvedPatientId, organizationId: patientDetails?.organizationId })
      : false;
  const edClockNow = edLane || hfEdPorts ? await edCallNow(resolvedPatientId) : new Date();
  const realtimeAutoPublicModules =
    [
      // The call's actual clock, present from the first turn (2026-08-20).
      buildCurrentClockPromptBlock(edClockNow, patientTimeZone),
      // P0-3: pre-identity on ED, so the ED wording names no discharge.
      edLane
        ? buildOutreachTimingPromptBlock(edClockNow, 'en', { protocol: 'ed_discharge' })
        : buildOutreachTimingPromptBlock(hfEdPorts ? edClockNow : new Date(), 'en'),
      // P0-3: the variant modules are HF content (the 'teach_back' key is
      // shared with the ED in-ED session), so never on the ED lane — mirrors
      // voice-phase-config's variantBlocks. Covered with the deferred path by
      // ed-live-prompt-no-hf.test.ts.
      ...(isCallVariantModulesEnabled() && !edLane
        ? [buildCallVariantBlock({ variant: callVariant, language: 'en' })]
        : []),
    ]
      .filter(Boolean)
      .join('\n\n') || undefined;

  // These name the patient's own medications, flagged concerns, and — with
  // FEATURE_APPOINTMENTS_CONTEXT on — the providers and locations of their
  // upcoming appointments, so they stay behind the identity gate.
  // 3.2: patient-local early-window day, with protocol-day fallback.
  const medWalkProtocolDay = edLane
    ? undefined // the med walk never renders on ED (below)
    : resolvedPatientId
    ? await resolveMedWalkProtocolDay(
        resolvedPatientId,
        fullPatientContext?.dischargeDate,
        patientTimeZone,
        hfEdPorts ? edClockNow : undefined
      )
    : daysSinceDischarge(fullPatientContext?.dischargeDate);
  // Next scheduled call, so Heather can tell the patient when it is and offer
  // to move it to a time that suits them (identity-gated: it is their schedule).
  const nextCallBlock = resolvedPatientId
    ? await buildNextScheduledCallBlock(resolvedPatientId, patientTimeZone, edClockNow)
    : null;
  // Upcoming-appointments block (loop nudge / coordinator availability probe).
  // Built here on the async path because buildRealtimeVoicePatientContext is a
  // sync builder from the patient row and cannot do the calendar read — without
  // this the block never reached a voice call (upcomingAppointmentsBlock was
  // always undefined here). Flag-gated inside formatUpcomingAppointmentsBlock.
  // P0-4 step 4: lane options (HF unchanged; ED a plain list, no probe; the
  // in-ED teach-back none). ed-live-prompt-no-hf.test.ts covers both paths.
  const appointmentsBlockOptions = voiceAppointmentsBlockOptions({
    protocol: voiceProtocol,
    edTeachBackSession: edLane && callVariant === 'teach_back',
  });
  const upcomingAppointmentsBlock =
    resolvedPatientId && appointmentsBlockOptions
      ? formatUpcomingAppointmentsBlock(
          await loadUpcomingAppointments(resolvedPatientId).catch(() => []),
          'en',
          appointmentsBlockOptions
        )
      : undefined;
  // Nov 4, 2026: what was said on earlier calls, for ED. The HF phone prompt
  // never printed the history it was folded into (buildCompactPatientSummary);
  // HF_ED_PORTS (Dec 15, 2026) carries it here, with the opening line, for the
  // listed organizations.
  const edRecentContactBlock =
    (edLane || hfEdPorts) && resolvedPatientId
      ? await buildEdRecentContactBlock(resolvedPatientId, patientTimeZone, { withOpening: hfEdPorts })
      : undefined;
  // Nov 4, 2026: the visit (= enrollment) date and which day after it today is.
  const edVisitBlock =
    edLane && resolvedPatientId
      ? await buildEdVisitBlock(resolvedPatientId, patientDetails?.dischargeDate, patientTimeZone, edClockNow, callVariant === 'teach_back')
      : undefined;
  const realtimeAutoSessionModules =
    [
      edVisitBlock,
      edRecentContactBlock,
      openEscalationsBlock,
      // P0-3: the ED destination block rides here, behind the identity gate.
      edLane ? destinationBlock : undefined,
      upcomingAppointmentsBlock,
      // Close the loop (FEATURE_CARE_LOOPS, dark): what is done and what we
      // still need, for care-loops lane patients only. Identity-gated here
      // (it names the patient's own plan), never in the opening prompt.
      careLoopContext?.promptBlock,
      // 3.1 (2026-08-20): the med walk renders on every HF phone call — no
      // flag. Only buildCallVariantBlock stays behind the variant flag.
      // P0-3: never on ED — the ED phase config carries its own medication
      // rules (ed-live-prompt-no-hf.test.ts covers both paths).
      edLane
        ? undefined
        : buildPerClassMedProbingBlock(
            fullPatientContext?.medicationsDetailed,
            'en',
            medWalkProtocolDay
          ),
      nextCallBlock,
    ]
      .filter(Boolean)
      .join('\n\n') || undefined;

  // Pin the transcription language to the patient's preferred language (and
  // bias toward clinical vocabulary) so input transcripts stop drifting into
  // auto-detected wrong languages on noisy telephony audio. For unknown
  // callers this still pins English + the clinical domain, which matches the
  // call's actual language until identity is established.
  const transcriptionHint = buildTranscriptionHint({
    language: patientDetails?.language,
    firstName: patientDetails?.firstName,
    lastName: patientDetails?.lastName,
    medications: fullPatientContext?.medications,
    ...edLaneHintOption(voiceProtocol),
  });

  const deferredContextPromise =
    resolvedPatientId && patientDetails
      ? buildDeferredSessionEnrichment({
          sessionId,
          patientId: resolvedPatientId,
          patientDetails,
          patientContextForRouter: patientContextForRouter!,
          callGuidance,
          promptWithCallState,
          awaitingCallerFirstTurn,
          heatherEscalationMode,
          callVariant,
          isReturningCheckIn,
          useDevPatientClock,
          ...(dischargePhotosLane ? { dischargePhotosLaneOn: true } : {}),
        })
      : undefined;

  const enrichment = {
    patientId: resolvedPatientId ?? undefined,
    patientContextForPrompt: fullPatientContext,
    patientContextForRouter,
    phaseConfig,
    voiceProtocol,
    voiceProtocolSource: (patientDetails ? 'record' : 'default') as VoiceProtocolSource,
    edTeachBackSession: voiceProtocol === 'ed_discharge' && callVariant === 'teach_back',
    edWhereToGo: edWhereToGoForSession(voiceProtocol, callVariant, edDischarge),
    ...(edDischarge?.context.paperFacts ? { edPaperFacts: edDischarge.context.paperFacts.facts } : {}),
    clinicalStudioSession: isClinicalStudioPatient(patientDetails),
    heatherEscalationMode,
    realtimeAutoCallGuidance: callGuidance || undefined,
    realtimeAutoSafeSessionInstructions: safeSessionInstructionsWithCallZero,
    caregiverPrimary,
    patientFirstName: patientDetails?.firstName ?? null,
    realtimeAutoSessionModules,
    realtimeAutoPublicModules,
    ...(hfEdPorts ? { hfPromptNow: edClockNow } : {}),
    escalationDestinationLabel,
    transcriptionHint,
    loadAssessmentWeightContext: false,
    deferredContextPromise,
    isReturningCheckIn,
    dischargePhotosLane: dischargePhotosLane ? true : undefined,
    dischargePhotoBlock: dischargePhotosLane && photoContext?.promptBlock ? photoContext.promptBlock : undefined,
    ...symptomCheckEnrichment(symptomCheckPlan, phaseConfig, escalationDestinationLabel),
  };
  const initialPhase = INITIAL_VOICE_PHASE;

  logger.info('Built session enrichment', {
    sessionId,
    patientId: resolvedPatientId ?? undefined,
    totalMs: Date.now() - enrichmentStart,
    patientLookupMs,
    configMetrics: getPhaseConfigMetrics(phaseConfig),
    hasPatientContext: !!fullPatientContext,
    hasCallGuidance: !!callGuidance,
    initialPhase,
    heatherProductionRuntime: 'realtime_2',
    heatherEscalationMode,
  });

  return enrichment;
}

export async function buildDeferredSessionEnrichment(options: {
  sessionId: string;
  patientId: string;
  patientDetails: Patient;
  patientContextForRouter: NonNullable<SessionEnrichmentData['patientContextForRouter']>;
  callGuidance: string;
  promptWithCallState?: string;
  awaitingCallerFirstTurn: boolean;
  heatherEscalationMode: VoiceEscalationMode;
  callVariant?: string;
  isReturningCheckIn: boolean;
  useDevPatientClock: boolean;
  /** FEATURE_DISCHARGE_PHOTOS: the fast path already turned the lane on (sticky). */
  dischargePhotosLaneOn?: boolean;
}): Promise<SessionEnrichmentData | undefined> {
  const enrichmentStart = Date.now();
  const [memoryPromptState, hfProfile, medicationsDetailed] = await Promise.all([
    buildPatientMemoryAgenda(options.patientId, {
      useDevPatientClock: options.useDevPatientClock,
    }).catch((error) => {
      logger.error(
        'Failed to load Memory V2 agenda during deferred session enrichment; continuing without it',
        error,
        {
          sessionId: options.sessionId,
          patientId: options.patientId,
        }
      );
      return {
        now: new Date().toISOString(),
        criticalContext: '',
        availableTopics: [],
        loops: [],
        concerns: [],
      };
    }),
    fetchHfProfile(options.patientId).catch((error) => {
      logger.error(
        'Failed to load HF profile during deferred session enrichment; continuing without it',
        error,
        {
          sessionId: options.sessionId,
          patientId: options.patientId,
        }
      );
      return null;
    }),
    fetchPatientMedicationsDetailed(options.patientId).catch((error) => {
      logger.error(
        'Failed to load detailed patient medications during deferred session enrichment; continuing without them',
        error,
        {
          sessionId: options.sessionId,
          patientId: options.patientId,
        }
      );
      return [];
    }),
  ]);
  const medsTableMeds = formatDetailedMedications(medicationsDetailed);

  const hfContext = hfProfile
    ? extractHfProfileContext(hfProfile, { caseContext: options.patientDetails?.caseContext ?? null })
    : null;
  const fullPatientContext = buildRealtimeVoicePatientContext(options.patientDetails, {
    memoryContext: memoryPromptState.criticalContext,
    hfContext,
    medicationsTableMeds: medsTableMeds,
    medicationsDetailed,
  });

  // ED pilot — same resolution as the fast path above, so a call enriched on
  // the deferred path renders the identical ED protocol.
  const voiceProtocol = resolveVoiceProtocol(options.patientDetails?.conditionRoute);
  const edDischarge = await withSinceLastCall(
    voiceProtocol === 'ed_discharge'
      ? await buildEdDischargeContextForPatient(options.patientId)
      : undefined,
    options.isReturningCheckIn ? options.patientId : undefined
  );

  const caregiverPrimary = await resolveCaregiverPrimaryForSession(
    options.sessionId,
    options.patientDetails
  );

  const deferredCallZeroScript = isCallZeroVariant(options.callVariant)
    ? buildCallZeroScript('en', {
        existingPrefs: readContactTimingPrefs(options.patientDetails?.caseContext ?? null),
      })
    : undefined;
  const deferredDestinationLabel = await loadEscalationDestinationLabelForPatient(options.patientId);
  // P0-3: same lane rule as the fast path (ed-live-prompt-no-hf.test.ts
  // renders both): ED drops the CTP lines and gates the block on identity.
  const edLane = voiceProtocol === 'ed_discharge';
  const deferredDestinationBlock = edLane
    ? buildEscalationDestinationBlock('en', deferredDestinationLabel, {
        protocol: 'ed_discharge',
        ...(isEdWhereToGoEnabled() ? { whereToGo: true } : {}),
      })
    : buildEscalationDestinationBlock('en', deferredDestinationLabel);
  const deferredSafeWithCallZero =
    [options.promptWithCallState, deferredCallZeroScript, edLane ? undefined : deferredDestinationBlock]
      .filter(Boolean)
      .join('\n\n') || undefined;

  const careLoopContext = await loadCareLoopConversationContext(options.patientId, {
    channel: 'voice',
    language: options.patientDetails?.language,
  });
  // Resolved before the config call (it used to come after): only the
  // timing moves, the value is the same.
  const deferredPatientTimeZone = await resolvePatientTimeZone(options.patientId);
  // FEATURE_DISCHARGE_PHOTOS (dark): same rule as the fast path.
  const deferredPhotoContext =
    isDischargePhotosEnabled() &&
    isDischargePhotoVoiceCall({
      protocol: voiceProtocol,
      callVariant: options.callVariant,
      woundCall: isWoundCareVoiceCall(options.callVariant, edDischarge?.woundCare),
      caregiverPrimary: Boolean(caregiverPrimary),
      clinicalStudio: isClinicalStudioPatient(options.patientDetails),
    })
      ? await loadDischargePhotoConversationContext(options.patientId, {
          channel: 'voice',
          language: options.patientDetails?.language,
          timeZone: deferredPatientTimeZone,
        })
      : null;
  // Sticky (plan 3.8 step 1): a failed deferred read never drops the photo
  // tools from a session whose lane is already on.
  const deferredDischargePhotosLane =
    deferredPhotoContext !== null ||
    options.dischargePhotosLaneOn === true;
  const deferredSymptomCheckPlan = await resolveCallSymptomCheck({
    patient: options.patientDetails,
    voiceProtocol,
    callVariant: options.callVariant,
    studio: isClinicalStudioPatient(options.patientDetails),
    edDischarge,
    whereToGo: edWhereToGoForSession(voiceProtocol, options.callVariant, edDischarge),
  });
  const phaseConfig = buildRealtimeAutoVoiceConfigSet({
    language: 'en',
    patientContext: fullPatientContext,
    callGuidance: options.callGuidance,
    safeSessionInstructions: options.promptWithCallState,
    patientCaseContext: options.patientDetails?.caseContext ?? null,
    skipIdentityGate: isClinicalStudioPatient(options.patientDetails),
    escalationDestinationLabel: deferredDestinationLabel,
    caregiverPrimary,
    escalationMode: options.heatherEscalationMode,
    waitForCallerFirst: options.awaitingCallerFirstTurn,
    toolSet: 'heather_2',
    toolDescriptionProfile: 'heather_2',
    callVariant: options.callVariant,
    isReturningCheckIn: options.isReturningCheckIn,
    protocol: voiceProtocol,
    edDischargeContext: edDischarge?.context,
    edDiagnosis: edDischarge?.diagnosis,
    edGenericModule: edDischarge?.genericModule,
    edKnowledge: edDischarge?.edKnowledge,
    edTeachBackV2: edDischarge?.teachBackV2,
    edTeachBackV3: edDischarge?.teachBackV3,
    edWhereToGo: edDischarge?.whereToGo,
    edTransitionsLane: edDischarge?.onTransitionsLane,
    purpose: edDischarge?.touchpointPurpose,
    patientAgeYears: edDischarge?.patientAgeYears,
    teachBackHistory: edDischarge?.teachBackHistory,
    careLoopsLane: Boolean(careLoopContext),
    woundCare: edDischarge?.woundCare,
    ...(deferredDischargePhotosLane ? { dischargePhotosLane: true } : {}),
    ...(deferredSymptomCheckPlan
      ? {
          symptomCheckTools: checkSymptomRealtimeTools(deferredSymptomCheckPlan),
          symptomCheckAssessAnswers: symptomCheckAssessAnswers(deferredSymptomCheckPlan),
        }
      : {}),
  });

  // Mirrors the fast-path composition above: timing reference always, variant
  // modules only behind their flag.
  // Same PHI split as the fast path above.
  // HF_ED_PORTS (Dec 15, 2026): same rule as the fast path.
  const deferredHfEdPorts = edLane
    ? false
    : await isHfEdPortsForCall({
        patientId: options.patientId,
        organizationId: options.patientDetails?.organizationId,
      });
  const deferredEdClockNow = edLane || deferredHfEdPorts
    ? await edCallNow(options.patientId)
    : new Date();
  const realtimeAutoPublicModules =
    [
      buildCurrentClockPromptBlock(deferredEdClockNow, deferredPatientTimeZone),
      // P0-3: same ED wording as the fast path.
      edLane
        ? buildOutreachTimingPromptBlock(deferredEdClockNow, 'en', { protocol: 'ed_discharge' })
        : buildOutreachTimingPromptBlock(deferredHfEdPorts ? deferredEdClockNow : new Date(), 'en'),
      // P0-3: HF variant modules never on ED (same as the fast path).
      ...(isCallVariantModulesEnabled() && !edLane
        ? [buildCallVariantBlock({ variant: options.callVariant, language: 'en' })]
        : []),
    ]
      .filter(Boolean)
      .join('\n\n') || undefined;

  // 3.1 (2026-08-20): compose ALL session modules here, matching the fast
  // path — the deferred rebuild used to overwrite realtimeAutoSessionModules
  // with the med block alone, dropping open escalations and upcoming
  // appointments from the live prompt.
  const deferredOpenEscalationsBlock = await buildOpenEscalationsBlock(
    options.patientId,
    'en'
  ).catch(() => undefined);
  const deferredMedWalkProtocolDay = edLane
    ? undefined // the med walk never renders on ED (below)
    : await resolveMedWalkProtocolDay(
        options.patientId,
        fullPatientContext.dischargeDate,
        deferredPatientTimeZone,
        deferredHfEdPorts ? deferredEdClockNow : undefined
      );
  const deferredNextCallBlock = await buildNextScheduledCallBlock(
    options.patientId,
    deferredPatientTimeZone,
    deferredEdClockNow
  );
  // Same appointment block as the fast path above — built here so the deferred
  // rebuild does not drop it (fullPatientContext.upcomingAppointmentsBlock is
  // never set by the sync context builder).
  // P0-4 step 4: same lane options as the fast path.
  const deferredAppointmentsBlockOptions = voiceAppointmentsBlockOptions({
    protocol: voiceProtocol,
    edTeachBackSession: edLane && options.callVariant === 'teach_back',
  });
  const deferredUpcomingAppointmentsBlock =
    options.patientId && deferredAppointmentsBlockOptions
      ? formatUpcomingAppointmentsBlock(
          await loadUpcomingAppointments(options.patientId).catch(() => []),
          'en',
          deferredAppointmentsBlockOptions
        )
      : undefined;
  // Nov 4, 2026: same recent-contact block as the fast path, so the rebuild keeps it.
  const deferredEdRecentContactBlock = edLane || deferredHfEdPorts
    ? await buildEdRecentContactBlock(options.patientId, deferredPatientTimeZone, {
        withOpening: deferredHfEdPorts,
      })
    : undefined;
  const deferredEdVisitBlock = edLane
    ? await buildEdVisitBlock(
        options.patientId,
        options.patientDetails?.dischargeDate,
        deferredPatientTimeZone,
        deferredEdClockNow,
        options.callVariant === 'teach_back'
      )
    : undefined;
  const realtimeAutoSessionModules =
    [
      deferredEdVisitBlock,
      deferredEdRecentContactBlock,
      deferredOpenEscalationsBlock,
      // P0-3: the ED destination block rides here, behind the identity gate.
      edLane ? deferredDestinationBlock : undefined,
      deferredUpcomingAppointmentsBlock,
      // Close the loop (dark): same block as the fast path.
      careLoopContext?.promptBlock,
      // P0-3: no HF med walk on ED (same as the fast path).
      edLane
        ? undefined
        : buildPerClassMedProbingBlock(
            fullPatientContext.medicationsDetailed,
            'en',
            deferredMedWalkProtocolDay
          ),
      deferredNextCallBlock,
    ]
      .filter(Boolean)
      .join('\n\n') || undefined;

  const transcriptionHint = buildTranscriptionHint({
    language: options.patientDetails.language,
    firstName: options.patientDetails.firstName,
    lastName: options.patientDetails.lastName,
    medications: fullPatientContext.medications,
    ...edLaneHintOption(voiceProtocol),
  });

  logger.info('Built deferred session enrichment', {
    sessionId: options.sessionId,
    patientId: options.patientId,
    totalMs: Date.now() - enrichmentStart,
    memoryTopicCount: memoryPromptState.availableTopics.length,
    medicationCount: fullPatientContext.medications?.length || 0,
    historyLength: fullPatientContext.history?.length || 0,
    hasHfProfile: !!hfContext,
  });

  return {
    patientId: options.patientId,
    patientContextForPrompt: fullPatientContext,
    patientContextForRouter: options.patientContextForRouter,
    phaseConfig,
    voiceProtocol,
    voiceProtocolSource: 'record',
    edTeachBackSession: voiceProtocol === 'ed_discharge' && options.callVariant === 'teach_back',
    edWhereToGo: edWhereToGoForSession(voiceProtocol, options.callVariant, edDischarge),
    ...(edDischarge?.context.paperFacts ? { edPaperFacts: edDischarge.context.paperFacts.facts } : {}),
    clinicalStudioSession: isClinicalStudioPatient(options.patientDetails),
    heatherEscalationMode: options.heatherEscalationMode,
    realtimeAutoCallGuidance: options.callGuidance || undefined,
    realtimeAutoSafeSessionInstructions: deferredSafeWithCallZero,
    caregiverPrimary,
    patientFirstName: options.patientDetails?.firstName ?? null,
    realtimeAutoSessionModules,
    realtimeAutoPublicModules,
    ...(deferredHfEdPorts ? { hfPromptNow: deferredEdClockNow } : {}),
    escalationDestinationLabel: deferredDestinationLabel,
    transcriptionHint,
    // A wound care call never asks for a daily weight (FEATURE_WOUND_CARE_PROTOCOL).
    loadAssessmentWeightContext: !isWoundCareVoiceCall(options.callVariant, edDischarge?.woundCare),
    // ED calls (wound care included) have no weight or fluid and salt topic.
    callAgenda: applyEdCallAgenda(
      await buildCallAgenda(options.patientId, options.patientDetails.language === 'es' ? 'es' : 'en'),
      voiceProtocol === 'ed_discharge' && Boolean(edDischarge?.context)
    ),
    dischargePhotosLane: deferredDischargePhotosLane ? true : undefined,
    dischargePhotoBlock:
      deferredDischargePhotosLane && deferredPhotoContext?.promptBlock ? deferredPhotoContext.promptBlock : undefined,
    ...symptomCheckEnrichment(deferredSymptomCheckPlan, phaseConfig, deferredDestinationLabel),
  };
}


/**
 * True from the patient's second voice check-in onward.
 *
 * Counts transcripts that STARTED BEFORE NOW rather than every row, because the
 * in-flight call may or may not have its own transcript row yet depending on
 * where in setup we are — the old `length >= 2` check meant the answer differed
 * between the bootstrap path and enrichment for the same call. Excluding the
 * current call's row makes it "has this patient completed a voice call before?",
 * which is the actual question and gives the same answer from either caller.
 */
/**
 * Nov 4, 2026: an at-home ED call with this patient has already been completed
 * (the schedule, not the clock, so simulated time works too). The in-ED session
 * and the in-ED intro do not count: after those, "since your visit" is right.
 */
/**
 * Nov 4, 2026: the RECENT CONTACT block (what was said on earlier calls) for an
 * ED call. The HF prompt carries it through the patient-context history; the
 * ED phone prompt is built from ED pieces and never read that history, so Day 2
 * did not follow up a medicine the patient planned to pick up and Day 7 asked
 * again whether a visit already reported booked was booked. Same memory as the
 * fast path (buildCallAttemptMemory over the stored call summaries). Undefined
 * when the summaries are off, there is no earlier call, or the read fails.
 *
 * A simulated-time test call (useDevPatientClock) reads "now" from the
 * simulated clock and dates each note by its effective_day (the simulated day
 * it belongs to): calls placed minutes apart in real time are days apart for
 * the patient, and the memory must not call a Day 2 note "earlier today".
 */
export async function buildEdRecentContactBlock(
  patientId: string,
  timeZone: string,
  options: { withOpening?: boolean } = {}
): Promise<string | undefined> {
  if (!isLastCallSummaryEnabled()) return undefined;
  try {
    const [rawSummaryRows, activeProtocols, patientEscalations] = await Promise.all([
      patientCallSummaryRepository.listByPatientId(patientId, 12),
      patientProtocolRepository
        .findActiveByPatientId(patientId)
        .catch(() => [] as Array<{ startDate?: Date | string | null }>),
      escalationRepository.findByPatientId(patientId).catch(() => [] as Array<{ transcriptId?: string | null }>),
    ]);
    const careProtocol = [...(activeProtocols ?? [])].sort(
      (a, b) => new Date(a.startDate ?? 0).getTime() - new Date(b.startDate ?? 0).getTime()
    )[0];
    const now = (await edSimulatedNow(patientId)) ?? undefined;
    const summaryRows = now ? shiftNotesToSimulatedDays(rawSummaryRows, timeZone) : rawSummaryRows;
    const memory = buildCallAttemptMemory({
      rows: summaryRows,
      protocolStartDate: careProtocol?.startDate ?? null,
      timeZone,
      ...(now ? { now } : {}),
      escalations: patientEscalations as Array<{
        transcriptId?: string | null;
        level?: string | null;
        promptType?: string | null;
        reason?: string | null;
      }>,
    });
    if (!memory?.text?.trim()) return undefined;
    const block = buildRecentContactBlock(memory.text, 'en', memory.structured);
    // HF_ED_PORTS: an HF call also gets the opening line ("your last call was 3
    // days ago"). ED has its own opening (buildEdOpeningLine).
    const opening = options.withOpening ? buildOpeningInstruction(memory) : null;
    return opening ? `${block}\n\n${opening}` : block;
  } catch (error) {
    logger.warn('Could not build the recent-contact block for an ED call', {
      patientId,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

/**
 * Nov 4, 2026: the ED VISIT block. The enrollment day is the discharge date, so
 * the visit date is the recorded discharge date when there is one, otherwise
 * the care protocol's start (the enrollment). Undefined when neither is known.
 */
export async function buildEdVisitBlock(
  patientId: string,
  dischargeDate: Date | string | null | undefined,
  timeZone: string,
  now: Date,
  inEd: boolean
): Promise<string | undefined> {
  try {
    let visit = dischargeDate ? new Date(dischargeDate) : null;
    if (!visit || Number.isNaN(visit.getTime())) {
      const protocols = await patientProtocolRepository.findActiveByPatientId(patientId).catch(() => []);
      const start = [...(protocols ?? [])]
        .map((p: { startDate?: Date | string | null }) => (p.startDate ? new Date(p.startDate) : null))
        .filter((d): d is Date => Boolean(d) && !Number.isNaN((d as Date).getTime()))
        .sort((a, b) => a.getTime() - b.getTime())[0];
      visit = start ?? null;
    }
    return buildEdVisitDateBlock({ visitDate: visit, now, timeZone, inEd }) || undefined;
  } catch (error) {
    logger.warn('Could not build the ED visit block', {
      patientId,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

/** Nov 4, 2026: "now" for an ED call: the test patient's simulated clock when there is one, else real time. */
export async function edCallNow(patientId: string | null | undefined): Promise<Date> {
  return (await edSimulatedNow(patientId)) ?? new Date();
}

/**
 * ED_WHERE_TO_GO (WS-B): the where-to-go inputs this call's alert paths and
 * post-call number audit read. ED calls only, never a wound care call (it has
 * no numbers block); the context builder's inputs, or the chart-only minimum
 * when they did not resolve, so 911 and Poison Control are always allowed.
 */
export function edWhereToGoForSession(
  voiceProtocol: string | undefined,
  callVariant: string | undefined,
  edDischarge: { whereToGo?: EdWhereToGoInputs; woundCare?: unknown; context?: Parameters<typeof minimalWhereToGoInputs>[0] } | undefined
): EdWhereToGoInputs | undefined {
  if (voiceProtocol !== 'ed_discharge' || !isEdWhereToGoEnabled()) return undefined;
  if (callVariant === WOUND_CARE_VARIANT && edDischarge?.woundCare && isFeatureEnabled('FEATURE_WOUND_CARE_PROTOCOL')) {
    return undefined;
  }
  return edDischarge?.whereToGo ?? minimalWhereToGoInputs(edDischarge?.context);
}

/**
 * FEATURE_SYMPTOM_CHECK (dark): resolved before the call's tools are built,
 * so check_symptom rides from the first turn. Undefined with the flag off (no
 * I/O), so the tools and the enrichment are exactly today's.
 */
export function resolveCallSymptomCheck(i: {
  patient: Patient | null | undefined;
  voiceProtocol: string | undefined;
  callVariant: string | undefined;
  studio: boolean;
  edDischarge: { edKnowledge?: { conditionIds?: readonly string[] }; context?: { warningSymptoms?: string[] } } | undefined;
  whereToGo: EdWhereToGoInputs | undefined;
}): ReturnType<typeof resolveVoiceSymptomCheck> {
  return resolveVoiceSymptomCheck({
    patient: i.patient,
    voiceProtocol: i.voiceProtocol,
    callVariant: i.callVariant,
    surface: i.studio ? 'studio' : 'voice_realtime',
    edConditionIds: i.edDischarge?.edKnowledge?.conditionIds,
    warningSigns: i.edDischarge?.context?.warningSymptoms,
    whereToGo: i.whereToGo,
  });
}

/** The enrichment fragment: no key with the flag off. */
export function symptomCheckEnrichment(
  plan: Awaited<ReturnType<typeof resolveVoiceSymptomCheck>>,
  phaseConfig: VoicePhaseConfigSet,
  destinationLabel: DestinationLabel | undefined
): { symptomCheck?: VoiceCheckInputs } {
  if (!plan) return {};
  const names = new Set([...phaseConfig.greeting.realtimeTools, ...phaseConfig.assessment.realtimeTools].map((t) => t.name));
  return {
    symptomCheck: {
      ...plan.inputs,
      checkTools: ['check_symptom', 'assess_ed_symptom'].filter((n) => names.has(n)),
      destinationLabel: destinationLabel ? destinationLabel.commitmentEn?.trim() || destinationLabel.en : null,
    },
  };
}

/** The ED context with `sinceLastCall` set when an earlier ED call is on file. */
export async function withSinceLastCall<T extends { context: EdDischargeContext } | undefined>(
  edDischarge: T,
  patientId?: string | null
): Promise<T> {
  if (!edDischarge || !patientId) return edDischarge;
  const since = await resolveSinceLastAtHomeCall(patientId);
  if (!since) return edDischarge;
  return { ...edDischarge, context: { ...edDischarge.context, sinceLastCall: since } };
}


/**
 * Nov 4, 2026: the test patient's simulated clock for an ED call, or null. Read
 * whenever the patient has one, not only when the call carries the
 * simulated-time flag: a time-travel test runs its later calls as ordinary
 * scheduled calls, and the call notes are already filed by this same clock
 * (last-call-summary.ts). Real patients never have one.
 */
export async function edSimulatedNow(patientId: string | null | undefined): Promise<Date | null> {
  if (!patientId) return null;
  const override = await devPatientTestingRepository.getTimeOverride(patientId).catch(() => undefined);
  return override?.simulatedNow ?? null;
}

/**
 * Which ED call was the last one completed: true = an at-home call, 'in_ed' =
 * the in-ED session (or intro), null = none on file ("since your visit").
 */
export async function resolveSinceLastAtHomeCall(patientId?: string | null): Promise<EdSinceLastCall | null> {
  if (!patientId) return null;
  try {
    const last = await patientProtocolRepository.lastCompletedEdCallSetting(patientId);
    return last === 'in_ed' ? 'in_ed' : last === 'at_home' ? true : null;
  } catch (error) {
    logger.warn('Could not resolve the last ED call; using "since your visit"', {
      patientId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
