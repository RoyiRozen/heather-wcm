/**
 * ED pilot — build the discharge facts an ED call is allowed to speak from.
 *
 * ONE builder, used by both the web path (ws/web-client.ts) and the phone path
 * (ws/realtime.ts), so a patient hears the same facts on either. Everything
 * here is READ from the record; nothing is inferred, defaulted to a clinical
 * value, or filled in from general medical knowledge. Missing fields are simply
 * absent — the prompt layer renders "Not documented" and Heather says so.
 *
 * Where the facts live (two shapes, both real)
 * -------------------------------------------
 * `patients.case_context` is a JSON *string*, and two different writers produce
 * two different shapes:
 *
 *   1. The discharge-summary upload (POST /api/patient-discharge-summary,
 *      routes/dashboard.ts) stores the whole parsed document under a
 *      `dischargeSummary` key AND flattens selected fields to the top level.
 *   2. The enrollment form (PatientEnrollmentPage) writes ONLY the flat shape —
 *      there is no `dischargeSummary` key at all.
 *
 * A reader that looked only at `dischargeSummary` would therefore render
 * "Not documented" for every field of an RA-enrolled patient — exactly the
 * pilot's main enrollment path. So each field falls back: nested parsed summary
 * first (richer, structured), then the flat caseContext key, then the HF
 * profile's discharge_instructions.
 */

import { STUDY_PROTOCOL_ID } from './study-assessment/types';
import { createLogger } from '../../../../packages/common/src/logger';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { medicationRepository } from '../../../../packages/storage/src/repositories/medication-repository';
import { hfPatientProfileRepository } from '../../../../packages/storage/src/repositories/hf-patient-profile-repository';
import { teachBackRepository } from '../../../../packages/storage/src/repositories/teach-back-repository';
import { patientProtocolRepository } from '../../../../packages/storage/src/repositories/patient-protocol-repository';
import { followupRequirementRepository } from '../../../../packages/storage/src/repositories/followup-requirement-repository';
import { scheduledAppointmentRepository } from '../../../../packages/storage/src/repositories/scheduled-appointment-repository';
import { organizationRepository } from '../../../../packages/storage/src/repositories/organization-repository';
import { isEdDischargeProtocolEnabled, isFeatureEnabled } from './feature-flags';
import { buildEdKnowledgePatientContext, type EdKnowledgePatientContext } from './ed-knowledge/patient-context';
import { resolveEdKnowledgeSite } from './ed-knowledge';
import { teachBackAttemptRepository } from '../../../../packages/storage/src/repositories/teach-back-attempt-repository';
import { resolveEpisodeKey } from './comprehension-episode';
import { extractKeyPoints, type KeyPoint, type StructuredFollowUp } from './teach-back-v2/key-points';
import { gapProfile, isTeachBackTopic, isTopicScore, type TopicAttempt, type TopicState } from './teach-back-v2/topics';
import type { TeachBackV3ContactInputs } from './teach-back-v3/plan';
import { isEdTeachbackOnePassEnabled } from '../../../../packages/triage/src/ed-pilot/settings';
import {
  buildGenericEdModuleFromDischarge,
  getEdDiagnosisModule,
  isEdDiagnosisKey,
  type EdDiagnosisKey,
  type EdDiagnosisModule,
  type TeachBackHistory,
} from './ed-diagnosis-modules';
import { readCareTeamEdits } from './care-team-edits';
import { loadReviewedUniversalRedFlags } from './ed-universal-red-flags';
import type { EdDischargeContext } from './ed-discharge-protocol.draft';
import type { WoundCareCallInputs } from './wound-pathway-types';
import { resolveWoundCareInputs } from './wound-care/context';
import { caseContextForModel, edPaperFactsField } from './paper-facts/read';
import { patientTimeZone } from './ed-episode-loader';
import { systemSettingsRepository } from '../../../../packages/storage/src/repositories/system-settings-repository';
import { isEdSafetyOpsEnabled } from '../../../../packages/triage/src/ed-pilot/settings';
import {
  edPatientTimeZoneFromCaseContext,
  isWithinEdActiveHours,
  parseEdActiveHours,
  pickEdTimeZone,
} from '../../../../packages/triage/src/ed-pilot/hours';
import { loadEdWhereToGoInputs, type EdWhereToGoInputs } from './where-to-go';
import { whereToGoPlanRowFromCallPlan } from './where-to-go/plan-row';
import type { WhereToGoPlanRow } from '../../../../packages/triage/src/where-to-go/types';
import { readActiveCallPlan, type ActiveCallPlanRead } from './call-plan/runner';
import { callPlanPromptConditions } from './call-plan/sources';
import type { CallPlan } from '../../../../packages/triage/src/call-plan/types';
import { PCP_WORDS, conditionNamedOnPapers, hasAnyPhrase } from '../../../../packages/triage/src/call-plan/words';

const logger = createLogger('ed-discharge-context');

/**
 * ED transitions (dark): did the calling-window clamp push this patient's
 * same-day call to the next morning?
 *
 * The intro prompt says "tonight I will call" or "tomorrow morning I will
 * call" from exactly this fact rather than guessing from the clock. The fact
 * is written by the scheduler onto the `ed_same_day_call` touchpoint's
 * `definitionSnapshot` (same shape POST /protocols/patients/:id/start-intro
 * reads); this reads it back so a LIVE intro call renders the right line.
 *
 * Never throws and never blocks a call: any failure returns null, which is the
 * pre-existing "tonight" wording.
 */
export async function readSameDayDeferral(
  patientId: string,
  deps: {
    findActiveByPatientId?: (id: string) => Promise<Array<{ id: string }>>;
    findScheduledTouchpoints?: (
      protocolId: string
    ) => Promise<Array<{ definitionSnapshot?: unknown; status?: unknown }>>;
  } = {}
): Promise<{ from?: string; to?: string; reason: string } | null> {
  if (!isFeatureEnabled('FEATURE_ED_TRANSITIONS')) return null;
  try {
    const findProtocols =
      deps.findActiveByPatientId ??
      ((id: string) => patientProtocolRepository.findActiveByPatientId(id));
    const findTouchpoints =
      deps.findScheduledTouchpoints ??
      ((protocolId: string) => patientProtocolRepository.findScheduledTouchpoints(protocolId));

    const protocols = await findProtocols(patientId);
    for (const protocol of protocols) {
      const scheduled = await findTouchpoints(protocol.id);
      for (const row of scheduled) {
        // The writer (patient-protocol-repository) records the clamp's two
        // endpoints beside the reason; carry them through rather than dropping
        // them, so a caller that wants to say WHEN has the data.
        const snapshot = row.definitionSnapshot as
          | {
              purpose?: string;
              sameDayDeferred?: { from?: unknown; to?: unknown; reason?: string } | null;
            }
          | null
          | undefined;
        if (snapshot?.purpose !== 'ed_same_day_call') continue;
        const deferred = snapshot?.sameDayDeferred;
        const reason = deferred?.reason;
        if (typeof reason === 'string' && reason.trim()) {
          const from = typeof deferred?.from === 'string' ? deferred.from.trim() : '';
          const to = typeof deferred?.to === 'string' ? deferred.to.trim() : '';
          return {
            ...(from ? { from } : {}),
            ...(to ? { to } : {}),
            reason: reason.trim(),
          };
        }
      }
    }
    return null;
  } catch (error) {
    logger.warn('Failed to read the same-day call deferral; intro keeps the default wording', {
      patientId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * The running touchpoint's `purpose` (from its definitionSnapshot), lane-free:
 * the most recent one the executor has taken off the queue, 'in_progress'
 * first, else the latest already-due pending/overdue row. Nothing is inferred
 * from the clock beyond "already due". Null when none.
 */
export async function readRunningTouchpointPurpose(
  patientId: string,
  deps: {
    findActiveByPatientId?: (id: string) => Promise<Array<{ id: string }>>;
    findScheduledTouchpoints?: (
      protocolId: string
    ) => Promise<Array<{ definitionSnapshot?: unknown; status?: unknown; scheduledAt?: unknown }>>;
  } = {}
): Promise<string | null> {
  const findProtocols =
    deps.findActiveByPatientId ??
    ((id: string) => patientProtocolRepository.findActiveByPatientId(id));
  const findTouchpoints =
    deps.findScheduledTouchpoints ??
    ((protocolId: string) => patientProtocolRepository.findScheduledTouchpoints(protocolId));

  let best: { purpose: string; scheduledAt: number; rank: number } | null = null;
  const protocols = await findProtocols(patientId);
  for (const protocol of protocols) {
    for (const row of await findTouchpoints(protocol.id)) {
      const snapshot = row.definitionSnapshot as { purpose?: string } | null | undefined;
      const purpose = snapshot?.purpose;
      if (typeof purpose !== 'string' || !purpose.trim()) continue;
      const status = String(row.status ?? '');
      const rank = status === 'in_progress' ? 2 : status === 'pending' || status === 'overdue' ? 1 : 0;
      if (rank === 0) continue;
      const scheduledAt = new Date(String(row.scheduledAt ?? 0)).getTime() || 0;
      if (rank === 1 && scheduledAt > Date.now()) continue; // not due yet
      if (!best || rank > best.rank || (rank === best.rank && scheduledAt > best.scheduledAt)) {
        best = { purpose: purpose.trim(), scheduledAt, rank };
      }
    }
  }
  return best?.purpose ?? null;
}

/**
 * ED transitions (dark): is this patient on the `ed_transitions_7day` preset,
 * and which touchpoint purpose is running right now?
 *
 * Both answers ride on this ONE builder's result so each voice call site keeps
 * a single one-line pass-through (the same style as `edGenericModule`) instead
 * of growing its own protocol/template lookups.
 *
 *   - `onTransitionsLane` gates anything this wave ADDS to a call. The flag
 *     alone is not enough: a WCM study-arm ED call in a flag-on org must never
 *     gain a tool.
 *   - `touchpointPurpose` is the RUNNING touchpoint's purpose (the one that is
 *     due now), which selects the per-touchpoint prompt framing.
 *
 * Never throws: a failure reads as "not on the lane, no purpose", which is
 * exactly today's behavior.
 */
export async function readTransitionsLaneAndPurpose(
  patientId: string,
  deps: {
    isEdTransitionsPatient?: (id: string) => Promise<boolean>;
    findActiveByPatientId?: (id: string) => Promise<Array<{ id: string }>>;
    findScheduledTouchpoints?: (
      protocolId: string
    ) => Promise<Array<{ definitionSnapshot?: unknown; status?: unknown; scheduledAt?: unknown }>>;
  } = {}
): Promise<{ onTransitionsLane: boolean; touchpointPurpose: string | null }> {
  const absent = { onTransitionsLane: false, touchpointPurpose: null } as const;
  if (!isFeatureEnabled('FEATURE_ED_TRANSITIONS')) return { ...absent };
  try {
    const onLane = deps.isEdTransitionsPatient
      ? await deps.isEdTransitionsPatient(patientId)
      : await (await import('./ed-transitions-post-call')).isEdTransitionsPatient(patientId);
    if (!onLane) return { ...absent };

    return { onTransitionsLane: true, touchpointPurpose: await readRunningTouchpointPurpose(patientId, deps) };
  } catch (error) {
    logger.warn('Failed to resolve the ED transitions lane; the call keeps its current behavior', {
      patientId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { ...absent };
  }
}

/**
 * What contact from us is scheduled after today? Read from the patient's
 * PENDING touchpoints after Day 0 (definitionSnapshot.dayOffset >= 1), across
 * their active protocols. The in-ED session row (callVariant 'teach_back') and
 * any rerun of it are Day 0 and never count. The in-ED close promises "a text
 * tomorrow and a call in a couple of days" only when this says scheduled.
 *
 * Never throws and never blocks a call: any failure returns null, which the
 * close reads as "nothing scheduled" (it then promises nothing).
 */
export async function readFollowUpContacts(
  patientId: string,
  deps: {
    findActiveByPatientId?: (id: string) => Promise<Array<{ id: string }>>;
    findScheduledTouchpoints?: (
      protocolId: string
    ) => Promise<Array<{ definitionSnapshot?: unknown; status?: unknown; scheduledAt?: unknown }>>;
  } = {}
): Promise<{ scheduled: boolean; nextLabel?: string } | null> {
  try {
    const findProtocols =
      deps.findActiveByPatientId ??
      ((id: string) => patientProtocolRepository.findActiveByPatientId(id));
    const findTouchpoints =
      deps.findScheduledTouchpoints ??
      ((protocolId: string) => patientProtocolRepository.findScheduledTouchpoints(protocolId));

    let next: { channel: string; dayOffset: number; at: number } | null = null;
    for (const protocol of await findProtocols(patientId)) {
      for (const row of await findTouchpoints(protocol.id)) {
        if (String(row.status ?? '') !== 'pending') continue;
        const snapshot = row.definitionSnapshot as
          | { dayOffset?: unknown; channel?: unknown; callVariant?: unknown }
          | null
          | undefined;
        const dayOffset = typeof snapshot?.dayOffset === 'number' ? snapshot.dayOffset : null;
        if (dayOffset === null || dayOffset < 1) continue;
        if (snapshot?.callVariant === 'teach_back') continue;
        const channel = snapshot?.channel === 'sms' ? 'text' : 'call';
        const at = new Date(String(row.scheduledAt ?? 0)).getTime() || 0;
        if (!next || dayOffset < next.dayOffset || (dayOffset === next.dayOffset && at < next.at)) {
          next = { channel, dayOffset, at };
        }
      }
    }
    return next
      ? { scheduled: true, nextLabel: `${next.channel} on day ${next.dayOffset}` }
      : { scheduled: false };
  } catch (error) {
    logger.warn('Could not read scheduled follow-up contacts; the in-ED close promises none', {
      patientId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

export interface EdDischargeContextResult {
  context: EdDischargeContext;
  diagnosis?: EdDiagnosisKey;
  genericModule?: EdDiagnosisModule;
  patientAgeYears?: number;
  teachBackHistory: TeachBackHistory;
  /**
   * ED transitions (dark): false unless the patient is on the
   * `ed_transitions_7day` preset AND the flag is on. Gates anything this wave
   * adds to a call, so a WCM study-arm call never gains it.
   */
  onTransitionsLane?: boolean;
  /**
   * ED transitions (dark): the running touchpoint's `purpose`, which selects
   * the per-touchpoint prompt framing. Null when unknown or off-lane.
   */
  touchpointPurpose?: string | null;
  /**
   * FEATURE_ED_KNOWLEDGE_BANK: the patient's enabled knowledge-bank conditions,
   * risk modifiers and citable discharge entries. Absent with the flag off, for
   * an org with no enabled conditions, or when no condition applies.
   */
  edKnowledge?: EdKnowledgePatientContext;
  /**
   * FEATURE_ED_TEACHBACK_V2: this patient's teach-back key points (from their
   * own discharge instructions) and the episode's open gaps, safety-ordered.
   */
  teachBackV2?: { keyPoints: KeyPoint[]; gaps: TopicState[]; episodeKey: string | null };
  /**
   * FEATURE_WOUND_CARE_PROTOCOL: the wound pathway, the decision tree, this
   * patient's wound facts and the running touchpoint's tree state. Absent with
   * the flag off, off the ed_wound_care preset, for a non-English patient, or
   * for an org with no wound care content. The voice config uses it only on a
   * callVariant 'wound_care' call.
   */
  woundCare?: WoundCareCallInputs;
  /**
   * ED pilot (WS-B, ED_WHERE_TO_GO, on by default): the where-to-go table rows,
   * paper warning lines, ED follow-up office phone and hours, after-hours reply
   * number and follow-up phone for this patient, read once here so nothing is
   * looked up later on the way to a page. Absent with the switch off (prompts
   * and lines byte-identical) or for a non-ED record.
   */
  whereToGo?: EdWhereToGoInputs;
  /**
   * ED pilot (WS-C, ED_TEACHBACK_ONE_PASS, on by default): the episode's topic
   * attempts and the running touchpoint's purpose, so an at-home call
   * reinforces only the teach-back topics still open (D13). Absent with the
   * switch off or for a non-ED record.
   */
  teachBackV3?: TeachBackV3ContactInputs;
}

/**
 * The episode's topic-scored teach-back attempts (teach_back_attempts rows with
 * a topic: v2 rows and v3 rows), as the gap profile reads them. Shared by
 * teach-back v2 and v3 so the gap profile runs with FEATURE_ED_TEACHBACK_V2 off.
 * Never throws: a failed lookup is no attempts.
 */
async function loadEpisodeTopicAttempts(patientId: string): Promise<{ episodeKey: string | null; attempts: TopicAttempt[] }> {
  const episodeKey = await resolveEpisodeKey(patientId).catch(() => null);
  const rows = episodeKey
    ? await teachBackAttemptRepository.listTopicAttemptsForEpisode(patientId, episodeKey).catch(() => [])
    : [];
  const attempts = rows
    .filter((a) => isTeachBackTopic(a.topic))
    .map((a) => ({
      id: a.id,
      topic: a.topic as NonNullable<typeof a.topic>,
      stage: a.stage,
      score: isTopicScore(a.score) ? a.score : null,
      clinicianScore: isTopicScore(a.clinicianScore) ? a.clinicianScore : null,
      createdAt: a.createdAt,
    }));
  return { episodeKey, attempts };
}

/**
 * Teach-back v3 (ED_TEACHBACK_ONE_PASS, WS-C): what an at-home call needs to
 * reinforce only the topics still open (D13): the episode's topic attempts and
 * the running touchpoint's purpose (Day 2 vs Day 7; read lane-free, unlike the
 * transitions framing). Switch first, ED records only, never throws: undefined
 * = the per-item history alone decides, with the Day 2 limits.
 */
async function resolveTeachBackV3(
  patientId: string,
  patient: { edDiagnosis?: string | null; conditionRoute?: string | null }
): Promise<TeachBackV3ContactInputs | undefined> {
  if (!isEdTeachbackOnePassEnabled() || !isEdPatientRecord(patient)) return undefined;
  try {
    const [{ attempts }, touchpointPurpose] = await Promise.all([
      loadEpisodeTopicAttempts(patientId),
      readRunningTouchpointPurpose(patientId).catch(() => null),
    ]);
    return { attempts, touchpointPurpose };
  } catch (error) {
    logger.warn('Teach-back v3 inputs unavailable; the per-item history decides', {
      patientId,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

/**
 * Teach-back v2 inputs. Flag-first, never throws: on any failure the call
 * keeps the existing teach-back flow (undefined).
 */
async function resolveTeachBackV2(
  patientId: string,
  context: EdDischargeContext,
  summary: Record<string, unknown>,
  ctx: Record<string, unknown>,
  medications: Array<{ medicationName: string; dosage?: string | null; frequency?: string | null; dischargeDirective?: string | null }>,
  structuredFollowUps: Array<Record<string, unknown>>
): Promise<EdDischargeContextResult['teachBackV2']> {
  if (!isFeatureEnabled('FEATURE_ED_TEACHBACK_V2')) return undefined;
  try {
    const text = [
      firstString(summary.dischargeInstructions, ctx.dischargeInstructions, ctx.providerDischargeInstructions),
      context.workupSummary,
    ]
      .filter((t, i, all): t is string => Boolean(t) && all.indexOf(t) === i)
      .join('\n\n');
    const directive = (d?: string | null) =>
      d === 'start' || d === 'change' || d === 'continue' || d === 'stop' ? d : null;
    const keyPoints = extractKeyPoints({
      text,
      diagnosis: context.dischargeDiagnosis ?? null,
      medications: medications.map((m) => ({
        line: [m.medicationName, m.dosage, m.frequency].filter(Boolean).join(' '),
        directive: directive(m.dischargeDirective),
      })),
      followUps: structuredFollowUps.map(
        (f): StructuredFollowUp => ({
          specialty: firstString(f.specialty, f.type) ?? null,
          provider: firstString(f.provider) ?? null,
          date: [firstString(f.date), firstString(f.time)].filter(Boolean).join(' ') || null,
          location: firstString(f.location) ?? null,
          phone: firstString(f.phone) ?? null,
        })
      ),
    });
    // Also the flat warning list, when the text had no return-precautions section.
    if (!keyPoints.some((k) => k.topic === 'RETURN_PRECAUTIONS')) {
      for (const w of context.warningSymptoms ?? []) {
        keyPoints.push({ id: `kp:return_precautions:${w.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40)}`, topic: 'RETURN_PRECAUTIONS', expected: w, source: { start: -1, end: -1, text: w } });
      }
    }
    const { episodeKey, attempts } = await loadEpisodeTopicAttempts(patientId);
    const gaps = gapProfile(attempts);
    return { keyPoints, gaps, episodeKey };
  } catch (error) {
    logger.warn('Teach-back v2 inputs unavailable; keeping the existing teach-back flow', {
      patientId,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

/** ED pilot program (WS-F): `ed_active_hours:<orgId>`, parsed (default 9am to 9pm). Never throws. */
async function readEdActiveHours(organizationId: string | null | undefined): Promise<{ start: string; end: string }> {
  if (!organizationId) return parseEdActiveHours(null);
  try {
    return parseEdActiveHours(await systemSettingsRepository.getEdActiveHoursRaw(organizationId));
  } catch {
    return parseEdActiveHours(null);
  }
}

/**
 * ED pilot program (WS-F, 6.6.1; polish round 5 N-18): the org's ED hours for
 * the in-ED close, and `edAfterHoursNow` only when the call starts outside them
 * in the patient's zone (case context zone, else the default; pure, no extra
 * read), so an in-hours context is key-for-key what it was.
 */
export async function edHoursContextFields(
  patient: { organizationId?: string | null; caseContext?: unknown },
  now: Date
): Promise<{ edActiveHours: { start: string; end: string }; edAfterHoursNow?: true }> {
  const edActiveHours = await readEdActiveHours(patient.organizationId);
  const timeZone = pickEdTimeZone(edPatientTimeZoneFromCaseContext(patient.caseContext));
  return isWithinEdActiveHours(now, timeZone, edActiveHours) ? { edActiveHours } : { edActiveHours, edAfterHoursNow: true };
}

/**
 * ED patient = a keyed ED diagnosis, or the ED protocol route (the same test as
 * resolveVoiceProtocol, inlined to keep this module's import graph small; both
 * read the flag through isEdDischargeProtocolEnabled). An HF patient whose
 * chart says "pneumonia" must never get ED content.
 */
export function isEdPatientRecord(patient: { edDiagnosis?: string | null; conditionRoute?: string | null }): boolean {
  return (
    isEdDiagnosisKey(patient.edDiagnosis) ||
    (isEdDischargeProtocolEnabled() && patient.conditionRoute === 'general')
  );
}

/**
 * Is this patient's voice call on the ED-discharge lane? The same rule as
 * resolveVoiceProtocol (voice-phase-config.ts), which chose the call's prompt,
 * inlined like isEdPatientRecord to keep this module's import graph small:
 * ED_DISCHARGE_PROTOCOL_ENABLED strictly 'true' AND conditionRoute 'general'.
 * Flag first, so with the protocol off there is no lookup. Never throws: a
 * failed lookup reads as not ED, which is today's (HF) behavior.
 */
export async function isEdDischargeVoiceLanePatient(
  patientId: string | null | undefined,
  deps: {
    findPatient?: (id: string) => Promise<{ conditionRoute?: string | null } | null | undefined>;
  } = {}
): Promise<boolean> {
  if (!isEdDischargeProtocolEnabled() || !patientId) return false;
  try {
    const find = deps.findPatient ?? ((id: string) => patientRepository.findById(id));
    const patient = await find(patientId);
    return patient?.conditionRoute === 'general';
  } catch (error) {
    logger.warn('Could not resolve the ED voice lane; using the HF tool wording', {
      patientId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/**
 * Knowledge-bank inputs for one patient. Flag-first, never throws: a failed
 * org lookup means "no org", which enables no conditions (fail closed) unless
 * ED_KNOWLEDGE_DEFAULT_SITE names a site to borrow (resolveEdKnowledgeSite).
 * The default site is applied only AFTER the ED-patient gate below, so it can
 * never pull an HF patient into the bank. Exported for tests.
 */
export async function resolveEdKnowledge(
  patient: {
    id?: string | null;
    edDiagnosis?: string | null;
    conditionRoute?: string | null;
    organizationId?: string | null;
    primaryDiagnosis?: string | null;
    caseContext?: unknown;
  },
  context: EdDischargeContext,
  summary: Record<string, unknown>,
  ctx: Record<string, unknown>,
  ageYears: number | undefined,
  /** WS-D: the call plan's bank conditions, used instead of the keyed diagnosis when set. */
  planConditions?: { conditionIds: readonly string[] }
): Promise<EdKnowledgePatientContext | undefined> {
  if (!isFeatureEnabled('FEATURE_ED_KNOWLEDGE_BANK')) return undefined;
  // ED patients only: a keyed ED diagnosis, or the ED protocol route (the same
  // test as resolveVoiceProtocol, inlined to keep this module's import graph
  // small). An HF patient whose chart says "pneumonia" must never be answered
  // from the ED bank.
  if (!isEdPatientRecord(patient)) return undefined;
  try {
    const org = patient.organizationId
      ? await organizationRepository.getById(patient.organizationId).catch(() => null)
      : null;
    const diagnoses = toStringList(summary.diagnoses) ?? [];
    const site = resolveEdKnowledgeSite(org?.slug ?? null);
    if (site.defaultSiteUsed) {
      logger.info('ED knowledge bank: org missing or unlisted, using ED_KNOWLEDGE_DEFAULT_SITE', {
        callflowEvent: 'ed.kb.default_site_used',
        patientId: patient.id ?? null,
        organizationId: patient.organizationId ?? null,
        siteKey: site.siteKey,
      });
    }
    return buildEdKnowledgePatientContext({
      edDiagnosis: patient.edDiagnosis,
      context,
      orgSlug: org?.slug ?? null,
      organizationId: patient.organizationId ?? null,
      enabledConditions: site.enabled,
      ageYears,
      // Without the stored paper facts (PLAN 3.5): they never feed the condition
      // matching. A chart without paper facts serializes exactly as before.
      chartText: chartTextForModel(patient.caseContext),
      dischargeInstructionsText: firstString(summary.dischargeInstructions, ctx.dischargeInstructions, ctx.providerDischargeInstructions),
      diagnosisText: [...diagnoses, firstString(ctx.diagnosis, ctx.primaryDiagnosis, patient.primaryDiagnosis)].filter(Boolean).join(' '),
      ...(planConditions ? { conditionIds: planConditions.conditionIds } : {}),
    });
  } catch (error) {
    logger.warn('ED knowledge context unavailable; knowledge bank off for this call', {
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

/** The case context as model-facing chart text, without the stored paper facts. */
function chartTextForModel(caseContext: unknown): string {
  const forModel = caseContextForModel(caseContext);
  return typeof forModel === 'string' ? forModel : JSON.stringify(forModel ?? '');
}

/** caseContext is a JSON string; tolerate an already-parsed object too. */
function parseCaseContext(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === 'object') return raw as Record<string, unknown>;
  if (typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    // A non-JSON caseContext is free text from an older record; it carries no
    // structured discharge facts, so an empty object is the honest read.
    return {};
  }
}

/** Coerce a value that may be a string, an array of strings, or absent. */
function toStringList(value: unknown): string[] | undefined {
  if (!value) return undefined;
  if (Array.isArray(value)) {
    const out = value
      .map((v) => (typeof v === 'string' ? v.trim() : typeof v === 'object' && v ? renderObjectLine(v as Record<string, unknown>) : ''))
      .filter((v): v is string => Boolean(v));
    return out.length > 0 ? out : undefined;
  }
  if (typeof value === 'string' && value.trim()) return [value.trim()];
  return undefined;
}

/** Render an object entry (e.g. a structured follow-up) as one readable line. */
function renderObjectLine(obj: Record<string, unknown>): string {
  return Object.values(obj)
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .join(' · ');
}

function firstString(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return undefined;
}

/** Age in whole years from a DOB string, if one is on file. */
function computeAge(dob: unknown): number | undefined {
  if (typeof dob !== 'string' || !dob.trim()) return undefined;
  const born = new Date(dob);
  if (Number.isNaN(born.getTime())) return undefined;
  const now = new Date();
  let age = now.getFullYear() - born.getFullYear();
  const monthDelta = now.getMonth() - born.getMonth();
  if (monthDelta < 0 || (monthDelta === 0 && now.getDate() < born.getDate())) age -= 1;
  return age >= 0 && age < 130 ? age : undefined;
}

/**
 * Medication lines, honoring the discharge directive (migration 0073).
 *
 * The directive is the most important thing on the list and the easiest to get
 * wrong out loud: a drug the patient has taken for years must never be
 * introduced as new, and a STOPPED drug must never be read as an instruction to
 * keep taking it. NULL directive stays unlabeled — unknown is not 'start'.
 */
function formatMedicationLine(med: {
  medicationName: string;
  dosage?: string | null;
  frequency?: string | null;
  dischargeDirective?: string | null;
}): string {
  let entry = med.medicationName;
  if (med.dosage) entry += ` ${med.dosage}`;
  if (med.frequency) entry += ` (${med.frequency})`;

  switch (med.dischargeDirective) {
    case 'start':
      return `NEW at discharge: ${entry}`;
    case 'continue':
      return `CONTINUE (already taking, unchanged): ${entry}`;
    case 'change':
      return `CHANGED at discharge (dose/frequency altered): ${entry}`;
    case 'stop':
      return `STOPPED at discharge — do not keep taking: ${entry}`;
    default:
      return entry;
  }
}

/**
 * Day-7 wrap fact (FEATURE_ED_TRANSITIONS): does this patient have a follow-up
 * requirement that is `booked` and whose appointment time is already in the
 * past? That — and only that — makes "how did the visit go?" a truthful
 * question on the Day-7 call. Never throws: false is the safe answer (Heather
 * asks about booking status instead of assuming a visit happened).
 */
async function hasElapsedBookedRequirement(patientId: string): Promise<boolean> {
  if (!isFeatureEnabled('FEATURE_ED_TRANSITIONS')) return false;
  try {
    const requirements = await followupRequirementRepository.listOpenForPatient(patientId);
    const booked = requirements.filter((row) => row.status === 'booked');
    if (booked.length === 0) return false;

    const now = Date.now();
    for (const requirement of booked) {
      if (requirement.scheduledAppointmentId) {
        const appointment = await scheduledAppointmentRepository
          .findById(requirement.scheduledAppointmentId)
          .catch(() => undefined);
        const at = appointment?.confirmedDate ?? null;
        if (at && new Date(at).getTime() < now) return true;
      }
      // No linked calendar row: the requirement's own deadline is the only
      // date on file, and a past deadline on a BOOKED requirement means the
      // visit was scheduled for a time that has now come and gone.
      if (!requirement.scheduledAppointmentId && requirement.dueBy) {
        const dueBy = new Date(`${requirement.dueBy}T23:59:59`);
        if (!Number.isNaN(dueBy.getTime()) && dueBy.getTime() < now) return true;
      }
    }
    return false;
  } catch (error) {
    logger.warn('Could not resolve the Day-7 booked-follow-up fact', {
      patientId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/** `caseContext.study` when it marks a WCM ED study participant, else null. */
function studyMarkerFrom(ctx: Record<string, unknown>): { protocol: string; participant: boolean } | null {
  const study = ctx.study as { protocol?: unknown; participant?: unknown } | null | undefined;
  return study && study.protocol === STUDY_PROTOCOL_ID && study.participant === true
    ? { protocol: STUDY_PROTOCOL_ID, participant: true }
    : null;
}

/**
 * WS-D: the call plan for this patient, or null (flag off, org not allowed, never
 * built). A stale or malformed stored plan is checked again against the papers and
 * used (R3 F-13). Never throws.
 */
async function resolveActiveCallPlan(patient: {
  id: string;
  phone?: string | null;
  organizationId?: string | null;
  edDiagnosis?: string | null;
  conditionRoute?: string | null;
  caseContext?: string | null;
}): Promise<Extract<ActiveCallPlanRead, { active: true }> | null> {
  if (!isFeatureEnabled('FEATURE_ED_CALL_PLAN')) return null;
  const read = await readActiveCallPlan(patient).catch(() => null);
  return read && read.active ? read : null;
}

/** WS-B (D-P1): the plan's own where-to-go row, or null (never throws). */
function safePlanRow(plan: CallPlan): WhereToGoPlanRow | null {
  try {
    return whereToGoPlanRowFromCallPlan(plan);
  } catch {
    return null;
  }
}

/**
 * The plan's condition label when it is printed on the papers; null otherwise (a
 * signal, a generic plan, or an RA pick of another family: R1 WSD-P1-3).
 */
function callPlanNamedLabel(plan: CallPlan): string | null {
  return conditionNamedOnPapers(plan.condition) && plan.condition.label.trim() ? plan.condition.label : null;
}

/**
 * R3 N-12 (WS-D, W3-14): every structured follow-up the discharge lists is a
 * visit with the primary care doctor. False with no follow-up data or with any
 * other visit, so those contexts stay key-for-key unchanged. The paper facts'
 * visits are checked where the stage renders (the context never depends on
 * them: paper facts change no other key).
 */
function followUpIsPrimaryCareOnly(structured: ReadonlyArray<Record<string, unknown>>): boolean {
  const text = (...values: unknown[]) => values.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).join(' ');
  const names = structured.map((f) => text(f.specialty, f.type, f.provider));
  return names.length > 0 && names.every((n) => n.length > 0 && hasAnyPhrase(n, PCP_WORDS));
}

/**
 * Nov 6, 2026: when the care team set the follow-up on the profile, the papers'
 * follow-ups are left out of the papers block, so Heather never reads two plans.
 */
function withoutPaperFollowUps(
  field: Pick<EdDischargeContext, 'paperFacts'>,
  followUpEdited: boolean
): Pick<EdDischargeContext, 'paperFacts'> {
  if (!followUpEdited || !field.paperFacts) return field;
  return { paperFacts: { ...field.paperFacts, facts: { ...field.paperFacts.facts, followUps: [] } } };
}

/**
 * The `paperFacts` context field, spread into the context only when there are
 * facts (never `paperFacts: undefined`). Never throws: a bad time zone or a
 * failed read leaves the field off, which is today's context.
 */
function paperFactsContextField(
  patient: { caseContext?: string | null },
  patientId: string,
  now: Date
): Pick<EdDischargeContext, 'paperFacts'> {
  try {
    const timeZone = patientTimeZone({ caseContext: patient.caseContext ?? null });
    const field = edPaperFactsField(patient.caseContext, now, timeZone, { patientId });
    return field ? { paperFacts: { ...field, timeZone } } : {};
  } catch (error) {
    logger.warn('Paper facts unavailable for this call; continuing without them', {
      patientId,
      callflowEvent: 'paper_facts.context_unavailable',
      error: error instanceof Error ? error.name : 'unknown',
    });
    return {};
  }
}

/**
 * Build the ED discharge context for one patient.
 *
 * Never throws: a call must still connect if a lookup fails. On failure the
 * caller gets a minimal context (first name only), which renders as
 * "Not documented" throughout rather than as invented facts.
 */
export async function buildEdDischargeContextForPatient(
  patientId: string,
  /** The clock for the paper facts' "today" (tests pass a fixed one). */
  now: Date = new Date()
): Promise<EdDischargeContextResult> {
  try {
    const patient = await patientRepository.findById(patientId);
    if (!patient) {
      return { context: {}, teachBackHistory: {} };
    }

    const [medications, hfProfile, teachBackHistory, sameDayDeferred, lane, followUpContacts] = await Promise.all([
      medicationRepository.findByPatientId(patientId, true).catch(() => []),
      hfPatientProfileRepository.findByPatientId(patientId).catch(() => null),
      teachBackRepository.getHistoryForPatient(patientId).catch(() => ({})),
      // Both are flag-gated inside and return the "absent" value with the flag
      // off, so the HF and WCM study prompts stay byte-identical.
      readSameDayDeferral(patientId),
      readTransitionsLaneAndPurpose(patientId),
      // What we have scheduled after today, for the in-ED close. Never throws.
      readFollowUpContacts(patientId),
    ]);

    const ctx = parseCaseContext(patient.caseContext);
    // Nov 6, 2026: the diagnosis and follow-up a clinician set on the profile win
    // over everything read from the papers.
    const careTeamEdits = readCareTeamEdits(ctx);
    // The nested parsed document when an AVS was uploaded; absent for the
    // enrollment-form path, which writes only the flat keys.
    const summary = (ctx.dischargeSummary && typeof ctx.dischargeSummary === 'object'
      ? (ctx.dischargeSummary as Record<string, unknown>)
      : {}) as Record<string, unknown>;

    // --- diagnosis -------------------------------------------------------
    // The pilot's stable module key wins (it is what selects the clinical
    // module); otherwise fall back to whatever the chart called it.
    const diagnosis = isEdDiagnosisKey(patient.edDiagnosis) ? patient.edDiagnosis : undefined;
    const parsedDiagnoses = toStringList(summary.diagnoses);
    // ED pilot (WS-D, FEATURE_ED_CALL_PLAN): the stored papers-first plan. Flag
    // first (no lookup when off), never a model call, never throws. Never built =
    // today's keyed module and a background rebuild; stale or malformed = the
    // stored plan checked again against the papers, plus the rebuild (R3 F-13).
    const activePlan = await resolveActiveCallPlan(patient);
    const chartDiagnosis = () =>
      firstString(parsedDiagnoses?.[0], ctx.diagnosis, ctx.primaryDiagnosis, patient.primaryDiagnosis);
    const dischargeDiagnosis = careTeamEdits.diagnosis
      ? careTeamEdits.diagnosis
      : activePlan
        ? // The papers' own words; never the keyed module's label (F5).
          (callPlanNamedLabel(activePlan.plan) ?? chartDiagnosis())
        : diagnosis
          ? getEdDiagnosisModule(diagnosis).label.en
          : chartDiagnosis();

    // --- warning symptoms ------------------------------------------------
    const warningSymptoms =
      careTeamEdits.warningSigns ?? toStringList(summary.warningSymptoms) ?? toStringList(ctx.warningSymptoms);

    // --- follow-up appointment -------------------------------------------
    // Structured first (provider/date/location split out), then the flat
    // enrollment shape, then the plain strings the parser produced.
    const structured = (Array.isArray(summary.followUpsStructured)
      ? summary.followUpsStructured
      : Array.isArray(ctx.followUpsStructured)
        ? ctx.followUpsStructured
        : []) as Array<Record<string, unknown>>;

    let followUpAppointment: EdDischargeContext['followUpAppointment'] = null;
    if (careTeamEdits.followUp) {
      followUpAppointment = { type: careTeamEdits.followUp };
    } else if (structured.length > 0) {
      const f = structured[0];
      followUpAppointment = {
        type: firstString(f.specialty, f.type),
        provider: firstString(f.provider),
        date: [firstString(f.date), firstString(f.time)].filter(Boolean).join(' ') || undefined,
        location: firstString(f.location),
        // Only when the discharge carries one, so a context without a phone
        // stays key-for-key what it was.
        ...(firstString(f.phone) ? { phone: firstString(f.phone) } : {}),
      };
    } else {
      const flat = ctx.followUpAppointment;
      if (flat && typeof flat === 'object' && !Array.isArray(flat)) {
        const f = flat as Record<string, unknown>;
        followUpAppointment = {
          type: firstString(f.specialty, f.type),
          provider: firstString(f.provider),
          date: [firstString(f.date), firstString(f.time)].filter(Boolean).join(' ') || undefined,
          location: firstString(f.location),
          ...(firstString(f.phone) ? { phone: firstString(f.phone) } : {}),
        };
      } else {
        const line = toStringList(flat) ?? toStringList(summary.followUp) ?? toStringList(ctx.followUp);
        if (line?.length) followUpAppointment = { type: line[0] };
      }
    }

    // --- medications -----------------------------------------------------
    // Real medication rows are authoritative (they carry the discharge
    // directive). Only when there are none do we fall back to the text list.
    const medicationLines = medications.length > 0
      ? medications.map(formatMedicationLine)
      : toStringList(summary.medications) ?? toStringList(ctx.medications);

    // --- documented workup (Wave 1.8) ------------------------------------
    // What the ED actually did and found, in the chart's own words. This is
    // the ONLY basis on which Heather may explain results; when absent she
    // says it is not documented rather than reconstructing it.
    const workupSummary = firstString(
      summary.briefNarrative,
      ctx.briefNarrative,
      summary.dischargeInstructions,
      ctx.dischargeInstructions,
      hfProfile?.briefNarrative,
      hfProfile?.dischargeInstructions
    );

    const context: EdDischargeContext = {
      patientFirstName: patient.firstName ?? undefined,
      dischargeDiagnosis,
      medications: medicationLines,
      warningSymptoms,
      followUpAppointment,
      workupSummary,
      // Spread only when set, so with the flag off the object is key-for-key
      // identical to what it was before this wave.
      ...(sameDayDeferred ? { sameDayDeferred } : {}),
      // Day-7 wrap (FEATURE_ED_TRANSITIONS): only when a requirement is booked
      // AND its appointment time has already passed may Heather ask how the
      // visit went. Otherwise she asks about booking status. Spread only when
      // true, so a flag-off context is unchanged key-for-key.
      ...((await hasElapsedBookedRequirement(patientId)) ? { bookedFollowupElapsed: true } : {}),
      // Only the in-ED close reads it; null (lookup failed) is left off, which
      // the close treats as nothing scheduled.
      ...(followUpContacts ? { followUpContacts } : {}),
      // Paper facts (PAPER_FACTS, PLAN 3.6): set only when the switch is on and
      // the chart holds checked facts; otherwise the key is absent, so the
      // context is key-for-key what it was.
      ...withoutPaperFollowUps(paperFactsContextField(patient, patientId, now), Boolean(careTeamEdits.followUp)),
      // ED pilot program (WS-F, 6.6.1): the org's ED hours for the in-ED close.
      // Only with ED_SAFETY_OPS on, so a switch-off context is key-for-key unchanged.
      ...(isEdSafetyOpsEnabled() ? await edHoursContextFields(patient, now) : {}),
      // ED pilot program (WS-C, 6.3.4): the study participant marker, participants
      // only, so every other context is key-for-key unchanged (read only by the
      // in-ED study block, and only while ED_STUDY_ASSESSMENT is on).
      ...(studyMarkerFrom(ctx) ? { study: studyMarkerFrom(ctx)! } : {}),
      // ED pilot (WS-D): the plan, for the ED text prompt. Only with a current
      // plan, so every other context is key-for-key unchanged.
      ...(activePlan ? { callPlan: activePlan.plan } : {}),
      // R3 N-12 (WS-D): only when the primary care visit is the only follow-up, so
      // every other context is key-for-key unchanged (read by the in-ED stage).
      ...(!careTeamEdits.followUp && followUpIsPrimaryCareOnly(structured) ? { followUpPrimaryCareOnly: true as const } : {}),
    };
    // WS-D: a current plan replaces the keyed module on every ED call and text
    // (it renders through the same generic-module path at both voice call sites).
    const genericModule = activePlan
      ? activePlan.module
      : diagnosis === undefined && isFeatureEnabled('FEATURE_ED_TRANSITIONS')
        ? buildGenericEdModuleFromDischarge(context, loadReviewedUniversalRedFlags())
        : undefined;

    const patientAgeYears = computeAge(ctx.dob ?? ctx.dateOfBirth) ?? hfProfile?.age ?? undefined;
    const edKnowledge = await resolveEdKnowledge(
      patient,
      context,
      summary,
      ctx,
      patientAgeYears,
      // WS-D: the plan's own bank conditions (none for a generic plan), never the keyed union.
      activePlan ? { conditionIds: callPlanPromptConditions(activePlan.plan).kbConditionIds } : undefined
    );
    const teachBackV2 = await resolveTeachBackV2(patientId, context, summary, ctx, medications, structured);
    // Switch-first inside; undefined for non-ED records (never throws).
    const teachBackV3 = await resolveTeachBackV3(patientId, patient);
    // Flag-first inside; undefined for everyone off the wound care lane.
    const woundCare = await resolveWoundCareInputs(patient, { workupSummary: context.workupSummary });
    // ED_WHERE_TO_GO (switch-first inside, never throws): ED records only.
    const whereToGo = isEdPatientRecord(patient)
      ? await loadEdWhereToGoInputs(
          activePlan
            ? // WS-D: the plan's row and family (a generic plan has none), never the keyed pick.
              // WS-B (D-P1): a generic plan's own signs become its where-to-go row.
              {
                ...callPlanPromptConditions(activePlan.plan).whereToGo,
                diagnosisText: '',
                context,
                planRow: safePlanRow(activePlan.plan),
              }
            : {
          edDiagnosis: patient.edDiagnosis ?? null,
          kbConditionIds: edKnowledge?.conditionIds ?? null,
          diagnosisText: [
            ...(toStringList(summary.diagnoses) ?? []),
            firstString(ctx.diagnosis, ctx.primaryDiagnosis, patient.primaryDiagnosis),
            context.dischargeDiagnosis,
          ]
            .filter(Boolean)
            .join(' '),
          context,
        })
      : undefined;
    return {
      context,
      // WS-D: with a current plan the keyed module does not render.
      diagnosis: activePlan ? undefined : diagnosis,
      genericModule,
      patientAgeYears,
      teachBackHistory,
      onTransitionsLane: lane.onTransitionsLane,
      touchpointPurpose: lane.touchpointPurpose,
      // Spread only when set, so a flag-off result is key-for-key unchanged.
      ...(edKnowledge ? { edKnowledge } : {}),
      ...(teachBackV2 ? { teachBackV2 } : {}),
      ...(teachBackV3 ? { teachBackV3 } : {}),
      ...(woundCare ? { woundCare } : {}),
      ...(whereToGo ? { whereToGo } : {}),
    };
  } catch (error) {
    logger.error('Failed to build ED discharge context; continuing with a minimal one', error, {
      patientId,
    });
    return { context: {}, teachBackHistory: {} };
  }
}
