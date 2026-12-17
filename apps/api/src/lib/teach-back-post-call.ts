import type { TeachBackResult, NewPatientNeed } from '../../../../packages/storage/src/db';
import { localDayKey } from '../../../../packages/storage/src/lib/local-time';
import { dashboardNotificationRepository } from '../../../../packages/storage/src/repositories/dashboard-notification-repository';
import { patientNeedsRepository } from '../../../../packages/storage/src/repositories/patient-needs-repository';
import { patientProtocolRepository } from '../../../../packages/storage/src/repositories/patient-protocol-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { teachBackRepository } from '../../../../packages/storage/src/repositories/teach-back-repository';
import { TIMING_PRIORS } from '../../../../packages/triage/src/cadence-evidence';
import { logHeatherAction } from '../../../../packages/triage/src/heather-action-sites';
import { createLogger } from '../../../../packages/common/src/logger';
import { isFeatureEnabled } from './feature-flags';
import {
  resolveTeachBackItemForPatient,
  scoreTranscriptTeachBack,
  scoreTranscriptTeachBackAttempts,
} from './teach-back-scorer';

const logger = createLogger('teach-back-post-call');

const TEACH_BACK_CALL_TYPES = new Set([
  'ed_same_day_call',
  'ed_day2_call',
  'ed_day7_wrap_call',
  'teach_back',
]);

type NeedRow = Omit<NewPatientNeed, 'patientId' | 'dayKey' | 'source'>;

function latestRowsByItem(rows: TeachBackResult[]): TeachBackResult[] {
  const latest = new Map<string, TeachBackResult>();
  for (const row of rows) {
    const existing = latest.get(row.itemKey);
    if (!existing || row.createdAt.getTime() >= existing.createdAt.getTime()) {
      latest.set(row.itemKey, row);
    }
  }
  return [...latest.values()];
}

function comprehensionTiming() {
  const timing = TIMING_PRIORS.comprehension;
  return {
    whenHelps: `within ${timing.optimalWithinHours}h`,
    why: timing.why,
    optimalWithinHours: timing.optimalWithinHours,
    decayHours: timing.decayHours,
    evidenceTag: timing.evidenceTag,
  };
}

async function resolveTimeZone(patientId: string): Promise<string> {
  const protocols = await patientProtocolRepository.findActiveByPatientId(patientId).catch(() => []);
  const protocol = protocols[0];
  return protocol
    ? patientProtocolRepository
        .resolveSchedulingTimeZone(protocol.id)
        .catch(() => 'America/New_York')
    : 'America/New_York';
}

export async function runTeachBackPostCall(args: {
  patientId: string;
  transcriptId?: string | null;
  callVariant?: string | null;
  purpose?: string | null;
}): Promise<void> {
  if (!isFeatureEnabled('FEATURE_ED_TRANSITIONS')) return;
  if (!args.transcriptId) return;

  await scoreTranscriptTeachBack({
    patientId: args.patientId,
    transcriptId: args.transcriptId,
  });

  const [rows, patient] = await Promise.all([
    teachBackRepository.listForTranscript(args.transcriptId),
    patientRepository.findById(args.patientId),
  ]);
  const latestRows = latestRowsByItem(rows);
  const requiredById = new Map<string, boolean>();

  for (const row of latestRows) {
    if (row.required !== null) {
      requiredById.set(row.id, row.required);
      continue;
    }
    const item = await resolveTeachBackItemForPatient({
      patientId: args.patientId,
      row,
      patientDiagnosis: patient?.edDiagnosis,
    }).catch(() => null);
    requiredById.set(row.id, item?.priority === 1);
  }

  // heather-action: explained — a REQUIRED item that was re-taught during the
  // call and came back correct is something Heather closed herself. Recorded
  // per item, lane-gated and best-effort; the patient's own words stay on the
  // teach-back row and are never copied into the ledger.
  for (const row of latestRows) {
    if (requiredById.get(row.id) !== true || !row.reTaught || row.outcome !== 'correct') continue;
    await logHeatherAction({
      patientId: args.patientId,
      transcriptId: args.transcriptId,
      kind: 'explained',
      summary: `Re-taught a required discharge instruction (${row.itemKey}) and the patient said it back correctly.`,
      refType: 'teach_back_result',
      refId: row.id,
      outcome: 'verified',
      verification: `patient said it back correctly after ${row.attempts} attempt(s)`,
    });
  }

  const needs = new Map<string, NeedRow>();
  for (const row of latestRows) {
    if (
      requiredById.get(row.id) !== true ||
      row.scoredOutcome === null ||
      row.scoredOutcome === row.outcome
    ) {
      continue;
    }

    const alreadyNotified = await dashboardNotificationRepository.hasTeachBackReview(
      args.transcriptId,
      row.itemKey
    );
    if (!alreadyNotified) {
      const confidence = Number(row.scoredConfidence);
      const confidenceLabel = Number.isFinite(confidence)
        ? `${Math.round(confidence * 100)}%`
        : 'not reported';
      const name = [patient?.firstName, patient?.lastName].filter(Boolean).join(' ').trim();
      await dashboardNotificationRepository.create({
        type: 'teach_back_review',
        title: 'Teach-back grade needs review',
        body: `${name || 'A patient'}: Heather graded ${row.itemKey} as ${row.outcome}; the second reader graded it as ${row.scoredOutcome} (${confidenceLabel} confidence).`,
        link: `/clinician-dashboard/patient/${args.patientId}#comprehension`,
        recipientRole: 'case_manager',
        actorName: 'Heather',
        payload: {
          organizationId: patient?.organizationId ?? null,
          patientId: args.patientId,
          transcriptId: args.transcriptId,
          itemKey: row.itemKey,
        },
      });
    }

    const confidence = Number(row.scoredConfidence);
    if (
      row.outcome === 'correct' &&
      row.scoredOutcome === 'incorrect' &&
      Number.isFinite(confidence) &&
      confidence >= 0.8
    ) {
      needs.set(`reader:${row.itemKey}`, {
        transcriptId: args.transcriptId,
        needType: 'comprehension',
        status: 'open',
        summary: `Second reader found a high-confidence incorrect teach-back for ${row.itemKey}`,
        evidence: {
          itemKey: row.itemKey,
          lastOutcome: row.outcome,
          scoredOutcome: row.scoredOutcome,
          scoredConfidence: confidence,
          transcriptId: args.transcriptId,
        },
        timeSensitivity: comprehensionTiming(),
        assessedAt: new Date(),
      });
    }
  }

  const closesTeachBackLoop =
    TEACH_BACK_CALL_TYPES.has(args.callVariant ?? '') ||
    TEACH_BACK_CALL_TYPES.has(args.purpose ?? '');
  if (closesTeachBackLoop) {
    for (const row of latestRows) {
      if (
        requiredById.get(row.id) === true &&
        (row.outcome === 'partial' || row.outcome === 'incorrect')
      ) {
        needs.set(`unclosed:${row.itemKey}`, {
          transcriptId: args.transcriptId,
          needType: 'comprehension',
          status: 'open',
          summary: `Required teach-back loop remained ${row.outcome}: ${row.itemKey}`,
          evidence: {
            itemKey: row.itemKey,
            lastOutcome: row.outcome,
            transcriptId: args.transcriptId,
          },
          timeSensitivity: comprehensionTiming(),
          assessedAt: new Date(),
        });
      }
    }
  }

  const now = new Date();
  const timeZone = await resolveTimeZone(args.patientId);
  await patientNeedsRepository.replaceForDay(
    args.patientId,
    localDayKey(now, timeZone),
    'teach_back_scorer',
    [...needs.values()].map((row) => ({ ...row, assessedAt: now }))
  );
}

/**
 * Post-contact comprehension pass for the ED comprehension lane
 * (FEATURE_ED_COMPREHENSION).
 *
 * A SEPARATE entry point from `runTeachBackPostCall` on purpose. That one is
 * gated on FEATURE_ED_TRANSITIONS, which is on the wcm-pilot deny-list
 * (pilot-runtime.ts DISALLOWED_PILOT_FLAGS) -- so anything hung off it can
 * never run in that deployment. Hanging this work there would have given the
 * revision a dependency the pilot can never satisfy.
 *
 * It does exactly one thing: score this contact's attempt rows with the
 * independent reader. The comprehension needs, the ledger writes and the
 * disagreement notifications stay where they are, on the transitions lane,
 * rather than being duplicated into a second path that could disagree with the
 * first.
 *
 * Never throws: it runs inside a fire-and-forget teardown, and scoring is
 * bookkeeping. A failure must never cost the patient their call.
 */
export async function runComprehensionPostCall(args: {
  patientId: string;
  transcriptId?: string | null;
}): Promise<{ ran: boolean }> {
  if (!isFeatureEnabled('FEATURE_ED_COMPREHENSION')) return { ran: false };
  if (!args.patientId || !args.transcriptId) return { ran: false };

  try {
    const result = await scoreTranscriptTeachBackAttempts({
      patientId: args.patientId,
      transcriptId: args.transcriptId,
    });
    logger.info('Comprehension post-call scoring complete', {
      callflowEvent: 'ed_comprehension.post_call.complete',
      patientId: args.patientId,
      transcriptId: args.transcriptId,
      ...result,
    });
    return { ran: true };
  } catch (error) {
    logger.error('Comprehension post-call scoring failed', error, {
      patientId: args.patientId,
      transcriptId: args.transcriptId,
    });
    return { ran: false };
  }
}
