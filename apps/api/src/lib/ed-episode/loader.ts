/**
 * Assemble one ED patient's episode state from the ledgers and run the pure
 * planner (FEATURE_ED_EPISODE_TRACKING). Read-only except `maybeDraftClosure`,
 * which writes at most one closure note per episode for a human to review.
 *
 * Contacts = the patient's transcripts since discharge (voice → call, sms →
 * sms; reached = the patient said anything). Trend per contact = the
 * assess_ed_symptom trend recorded in that transcript.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import { edEpisodeClosureRepository } from '../../../../../packages/storage/src/repositories/ed-episode-closure-repository';
import { edKnowledgeAnswerRepository } from '../../../../../packages/storage/src/repositories/ed-knowledge-answer-repository';
import { escalationRepository } from '../../../../../packages/storage/src/repositories/escalation-repository';
import { followupRequirementRepository } from '../../../../../packages/storage/src/repositories/followup-requirement-repository';
import { patientRepository } from '../../../../../packages/storage/src/repositories/patient-repository';
import { transcriptRepository } from '../../../../../packages/storage/src/repositories/transcript-repository';
import { readContactTimingPrefs } from '../../../../../packages/scheduler/src/scheduling-preferences';
import { buildEdDischargeContextForPatient, isEdPatientRecord } from '../ed-discharge-context';
import { syncRequirementsFromDischarge } from '../followup-requirements-sync';
import { isFeatureEnabled } from '../feature-flags';
import { ACTIVITY_SUMMARIES, logEdActivity } from './activity';
import { planEdCadence, type CadencePlan, type EpisodeContact, type SymptomTrend } from './cadence';
import { buildClosureNote, type ClosureNote } from './closure';

const logger = createLogger('ed-episode-loader');
const DAY_MS = 24 * 60 * 60 * 1000;

export interface EpisodeState {
  patientId: string;
  episodeKey: string | null;
  dischargeAt: Date | null;
  today: number;
  contacts: EpisodeContact[];
  plan: CadencePlan;
  note: ClosureNote | null;
}

function hasPatientTurn(messages: unknown): boolean {
  return Array.isArray(messages) && messages.some((m) => (m as { role?: string })?.role === 'user');
}

export async function loadEpisodeState(patientId: string, now: Date = new Date()): Promise<EpisodeState | null> {
  if (!isFeatureEnabled('FEATURE_ED_EPISODE_TRACKING')) return null;
  const patient = await patientRepository.findById(patientId);
  if (!patient) return null;
  const ed = await buildEdDischargeContextForPatient(patientId);
  if (!ed.edKnowledge) return null; // not an ED patient in an enabled org

  const dischargeAt = patient.dischargeDate ?? patient.createdAt ?? null;
  const dayOf = (d: Date) => (dischargeAt ? Math.floor((d.getTime() - dischargeAt.getTime()) / DAY_MS) : 0);

  const [transcripts, answers, escalations, followUps] = await Promise.all([
    transcriptRepository.findByPatientId(patientId),
    edKnowledgeAnswerRepository.listForPatient(patientId, 500),
    escalationRepository.findByPatientId(patientId),
    followupRequirementRepository.listForPatient(patientId),
  ]);
  const since = (d: Date) => !dischargeAt || d >= dischargeAt;

  const trendByTranscript = new Map<string, SymptomTrend>();
  for (const a of [...answers].reverse()) {
    if (a.transcriptId && a.symptomTrend) trendByTranscript.set(a.transcriptId, a.symptomTrend);
  }
  const tierByTranscript = new Map<string, 'RED' | 'YELLOW' | 'GREEN'>();
  for (const a of answers) {
    const t = a.redFlagTier as 'RED' | 'YELLOW' | 'GREEN' | null;
    if (!a.transcriptId || !t) continue;
    const prev = tierByTranscript.get(a.transcriptId);
    if (!prev || t === 'RED' || (t === 'YELLOW' && prev === 'GREEN')) tierByTranscript.set(a.transcriptId, t);
  }

  const contacts: EpisodeContact[] = transcripts
    .filter((t) => since(t.startedAt) && (t.channel === 'voice' || t.channel === 'sms'))
    .map((t) => ({
      day: Math.max(0, dayOf(t.startedAt)),
      channel: t.channel === 'sms' ? ('sms' as const) : ('call' as const),
      outbound: true,
      reached: hasPatientTurn(t.messages),
      trend: trendByTranscript.get(t.id) ?? null,
      tier: tierByTranscript.get(t.id) ?? null,
    }))
    .sort((a, b) => a.day - b.day);

  const openEsc = escalations.filter((e) => e.status !== 'resolved' && (!dischargeAt || e.createdAt >= dischargeAt));
  const openEscalationTier = openEsc.some((e) => e.level === 'emergency')
    ? 'RED'
    : openEsc.some((e) => e.level === 'urgent')
      ? 'YELLOW'
      : null;
  const gaps = ed.teachBackV2?.gaps ?? [];
  const safetyGapsOpen = gaps.filter(
    (g) => ['RETURN_PRECAUTIONS', 'MEDICATIONS_START', 'MEDICATIONS_CHANGE_STOP'].includes(g.topic) && (g.effectiveScore ?? 3) <= 1
  ).length;
  const prefs = readContactTimingPrefs(patient.caseContext ?? null);
  const today = Math.max(0, dayOf(now));

  const plan = planEdCadence({
    today,
    conditions: ed.edKnowledge.conditionIds,
    dischargeMedications: ed.context.medications ?? [],
    dischargeText: ed.context.workupSummary,
    preferences: { channel: prefs.preferredChannel ?? null, bestTime: prefs.preferredCallTime ?? prefs.preferredTimeOfDay ?? null },
    contacts,
    openEscalationTier,
    safetyGapsOpen,
  });

  const lastTrend = [...contacts].reverse().find((c) => c.trend)?.trend ?? null;
  const note = plan.close
    ? buildClosureNote({
        reason: plan.close.reason,
        contacts,
        questions: answers
          .filter((a) => a.kind === 'question')
          .map((a) => ({ questionText: a.questionText, outcome: a.outcome, sourceIds: a.sourceIds })),
        finalTrend: lastTrend,
        gaps: gaps.map((g) => ({ topic: g.topic, preScore: g.preScore, effectiveScore: g.effectiveScore })),
        followUps: followUps.map((f) => ({ type: f.requirementType, specialty: f.specialty, status: f.status })),
        escalations: escalations
          .filter((e) => !dischargeAt || e.createdAt >= dischargeAt)
          .map((e) => ({ level: e.level, status: e.status })),
      })
    : null;

  return { patientId, episodeKey: ed.teachBackV2?.episodeKey ?? null, dischargeAt, today, contacts, plan, note };
}

/**
 * After a contact: if the plan says close, draft ONE closure note for a human
 * to approve. Fire-and-forget from the post-call / SMS paths; never throws.
 */
export async function maybeDraftClosure(patientId: string | null | undefined): Promise<void> {
  if (!patientId || !isFeatureEnabled('FEATURE_ED_EPISODE_TRACKING')) return;
  try {
    const record = await patientRepository.findById(patientId);
    if (!record || !isEdPatientRecord(record)) return;
    // Plan 3.3: the tracker is filled from the discharge instructions (idempotent upsert).
    await syncRequirementsFromDischarge(patientId).catch(() => null);
    const state = await loadEpisodeState(patientId);
    if (!state?.note || !state.plan.close) return;
    const patient = record;
    const { created } = await edEpisodeClosureRepository.draftOnce({
      patientId,
      organizationId: patient?.organizationId ?? null,
      episodeKey: state.episodeKey ?? `discharge:${state.dischargeAt?.toISOString().slice(0, 10) ?? 'unknown'}`,
      note: state.note as unknown as Record<string, unknown>,
      reason: state.plan.close.reason,
    });
    if (created) {
      logEdActivity({
        patientId,
        actorType: 'AI',
        activityType: 'DOCUMENTATION',
        kind: 'closed',
        summary: ACTIVITY_SUMMARIES.closureDrafted,
      });
    }
  } catch (error) {
    logger.warn('Episode closure not drafted', { patientId, error: error instanceof Error ? error.message : String(error) });
  }
}
