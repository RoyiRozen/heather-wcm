/**
 * Database-backed loader for the pure resolution-ledger assembler.
 * Source rows stay org-scoped and are reduced to the assembler's input shape;
 * the returned rows expose only initials plus a short opaque patient id.
 */
import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import {
  db,
  users,
  heatherActions,
  patientProtocols,
  protocolTemplates,
  type CareLoop,
  type CoverageObservation,
  type Escalation,
  type FollowupRequirement,
  type Patient,
  type PendingItem,
  type TeachBackResult,
} from '../../../../packages/storage/src/db';
import { escalationRepository } from '../../../../packages/storage/src/repositories/escalation-repository';
import { pendingItemRepository } from '../../../../packages/storage/src/repositories/pending-item-repository';
import { followupRequirementRepository } from '../../../../packages/storage/src/repositories/followup-requirement-repository';
import { coverageObservationRepository } from '../../../../packages/storage/src/repositories/coverage-observation-repository';
import { teachBackRepository } from '../../../../packages/storage/src/repositories/teach-back-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { shortId } from '../../../../packages/storage/src/lib/feedback-tasks-markdown';
import { initialsOf } from '../reporting/heather-activity';
import { careLoopRepository } from '../../../../packages/storage/src/repositories/care-loop-repository';
import { isFeatureEnabled } from '../lib/feature-flags';
import { loopTitle } from '../lib/care-loops/text';
import {
  assembleResolutionLedger,
  type LedgerRow,
  type ResolutionLedgerInput,
} from './resolution-ledger';

export interface ResolutionLedgerQuery {
  organizationId: string;
  from: Date;
  to: Date;
  patientId?: string;
  presetKey?: string;
}

export interface ResolutionLedgerSourceRows {
  escalations: Array<
    Pick<
      Escalation,
      | 'id'
      | 'patientId'
      | 'promptType'
      | 'level'
      | 'createdAt'
      | 'verificationState'
      | 'reviewedAt'
      | 'dispositionConfirmedVia'
      | 'reviewedByUserId'
    >
  >;
  pendingItems: Array<
    Pick<
      PendingItem,
      | 'id'
      | 'patientId'
      | 'itemType'
      | 'createdAt'
      | 'completedAt'
      | 'status'
      | 'resolutionOwner'
      | 'requiresPatientAction'
      | 'verifiedAt'
      | 'escalationId'
    >
  >;
  requirements: Array<
    Pick<
      FollowupRequirement,
      | 'id'
      | 'patientId'
      | 'requirementType'
      | 'specialty'
      | 'status'
      | 'bookedBy'
      | 'scheduledAppointmentId'
      | 'dueBy'
      | 'routing'
      | 'createdAt'
      | 'statusChangedAt'
    >
  >;
  coverageObservations: Array<
    Pick<
      CoverageObservation,
      'id' | 'patientId' | 'source' | 'payerClass' | 'matchesRecord' | 'recordedAt'
    >
  >;
  teachBackResults: Array<
    Pick<
      TeachBackResult,
      'id' | 'patientId' | 'itemKey' | 'outcome' | 'reTaught' | 'required' | 'createdAt'
    >
  >;
  /** Close the loop (C5.6). Optional: absent = no care-loop rows. */
  careLoops?: Array<
    Pick<CareLoop, 'id' | 'patientId' | 'kind' | 'titleParams' | 'details' | 'status' | 'closure' | 'patientAsks' | 'createdAt' | 'closedAt'> & {
      oneTapApproved: boolean;
    }
  >;
}

export type DeidentifiedLedgerRow = Omit<LedgerRow, 'patientId'> & {
  patient: { initials: string; shortId: string };
};

export type LoadedResolutionLedger = Omit<
  ReturnType<typeof assembleResolutionLedger>,
  'rows'
> & { rows: DeidentifiedLedgerRow[] };

export function routingActionFrom(routing: unknown): string | null {
  if (!routing || typeof routing !== 'object' || Array.isArray(routing)) return null;
  const action = (routing as Record<string, unknown>).action;
  return typeof action === 'string' ? action : null;
}

/** Pure source-row shaping; all resolution decisions remain in the assembler. */
export function mapResolutionLedgerInput(
  rows: ResolutionLedgerSourceRows,
  reviewerRoles: ReadonlyMap<string, string | null>,
  period: { from: Date; to: Date }
): ResolutionLedgerInput {
  return {
    period,
    now: period.to,
    escalations: rows.escalations.map((row) => ({
      id: row.id,
      patientId: row.patientId,
      promptType: row.promptType,
      level: row.level,
      createdAt: row.createdAt,
      verificationState: row.verificationState,
      reviewedAt: row.reviewedAt,
      dispositionConfirmedVia: row.dispositionConfirmedVia,
      reviewedByRole: row.reviewedByUserId
        ? reviewerRoles.get(row.reviewedByUserId) ?? null
        : null,
    })),
    pendingItems: rows.pendingItems.map((row) => ({
      id: row.id,
      patientId: row.patientId,
      itemType: row.itemType,
      createdAt: row.createdAt,
      resolvedAt: row.completedAt,
      status: row.status,
      resolutionOwner: row.resolutionOwner,
      requiresPatientAction: row.requiresPatientAction,
      verifiedAt: row.verifiedAt,
      escalationId: row.escalationId,
    })),
    requirements: rows.requirements.map((row) => ({
      id: row.id,
      patientId: row.patientId,
      requirementType: row.requirementType,
      specialty: row.specialty,
      status: row.status,
      bookedBy: row.bookedBy,
      scheduledAppointmentId: row.scheduledAppointmentId,
      dueBy: row.dueBy,
      routingAction: routingActionFrom(row.routing),
      createdAt: row.createdAt,
      statusChangedAt: row.statusChangedAt,
    })),
    coverageObservations: rows.coverageObservations.map((row) => ({
      id: row.id,
      patientId: row.patientId,
      source: row.source,
      payerClass: row.payerClass,
      matchesRecord: row.matchesRecord,
      recordedAt: row.recordedAt,
    })),
    careLoops: (rows.careLoops ?? []).map((row) => ({
      id: row.id,
      patientId: row.patientId,
      kind: row.kind,
      title: loopTitle(row),
      status: row.status,
      verifiedBy: row.closure?.verifiedBy ?? null,
      patientAsks: row.patientAsks,
      oneTapApproved: row.oneTapApproved,
      createdAt: row.createdAt,
      closedAt: row.closedAt,
    })),
    teachBackResults: rows.teachBackResults.map((row) => ({
      id: row.id,
      patientId: row.patientId,
      itemKey: row.itemKey,
      outcome: row.outcome,
      reTaught: row.reTaught,
      required: row.required,
      createdAt: row.createdAt,
    })),
  };
}

/** Pure PHI-minimizing substitution for API-facing ledger rows. */
export function attachPatientIdentities(
  rows: LedgerRow[],
  patients: ReadonlyMap<string, Pick<Patient, 'firstName' | 'lastName'>>
): DeidentifiedLedgerRow[] {
  return rows.map(({ patientId, ...row }) => {
    const patient = patients.get(patientId);
    return {
      ...row,
      patient: {
        initials: initialsOf(patient?.firstName, patient?.lastName),
        shortId: shortId(patientId),
      },
    };
  });
}

/**
 * The row filter both ledger dimensions share, as one pure predicate.
 *
 * `presetPatientIds` is null when no preset filter was asked for (everyone
 * passes) and a Set of the patients on that preset when one was — an EMPTY set
 * therefore correctly matches nobody, rather than silently meaning "no filter".
 * That distinction is the whole reason this is a named helper: getting it
 * backwards would turn "show me only the transitions lane" into "show me
 * everyone", which is exactly the dead-filter behavior this replaces.
 */
export function buildLedgerRowMatcher(
  patientId: string | undefined,
  presetPatientIds: ReadonlySet<string> | null
): <T extends { patientId: string }>(row: T) => boolean {
  return <T extends { patientId: string }>(row: T) =>
    (!patientId || row.patientId === patientId) &&
    (presetPatientIds === null || presetPatientIds.has(row.patientId));
}

export async function loadResolutionLedger(
  query: ResolutionLedgerQuery
): Promise<LoadedResolutionLedger> {
  const scope = {
    start: query.from,
    end: query.to,
    organizationIds: [query.organizationId],
  };
  const [escalations, pendingItems, requirements, coverageObservations, teachBackResults, loops] =
    await Promise.all([
      escalationRepository.findInPeriod(scope),
      pendingItemRepository.findCreatedInPeriod(scope),
      followupRequirementRepository.findCreatedInPeriod(scope),
      coverageObservationRepository.findRecordedInPeriod(scope),
      teachBackRepository.findCreatedInPeriod(scope),
      // Close the loop (C5.6): loops identified in the period (flag-gated; none exist otherwise).
      isFeatureEnabled('FEATURE_CARE_LOOPS')
        ? careLoopRepository
            .listForOrgs({ organizationIds: [query.organizationId], since: query.from })
            .then((rows) => rows.filter((row) => row.createdAt < query.to))
        : Promise.resolve([]),
    ]);
  const approvedLoopIds = loops.length
    ? new Set(
        (
          await db
            .select({ refId: heatherActions.refId })
            .from(heatherActions)
            .where(
              and(
                eq(heatherActions.refType, 'care_loop'),
                isNotNull(heatherActions.approvedAt),
                inArray(heatherActions.refId, loops.map((l) => l.id))
              )
            )
        ).map((row) => row.refId)
      )
    : new Set<string | null>();

  // The preset filter, resolved through the association that DOES exist:
  // patient_protocols → protocol_templates.preset_key (the same join
  // ed-cadence-scheduler / ed-transitions-post-call use to select a lane). One
  // query returns every patient on that preset; rows for anyone else are
  // dropped before assembly, so counts and rows agree.
  const presetKey = query.presetKey?.trim();
  const presetPatientIds = presetKey
    ? new Set(
        (
          await db
            .selectDistinct({ patientId: patientProtocols.patientId })
            .from(patientProtocols)
            .innerJoin(protocolTemplates, eq(patientProtocols.templateId, protocolTemplates.id))
            .where(eq(protocolTemplates.presetKey, presetKey))
        ).map((row) => row.patientId)
      )
    : null;

  const matchesPatient = buildLedgerRowMatcher(query.patientId, presetPatientIds);
  const sourceRows: ResolutionLedgerSourceRows = {
    escalations: escalations.filter(matchesPatient),
    pendingItems: pendingItems.filter(matchesPatient),
    requirements: requirements.filter(matchesPatient),
    coverageObservations: coverageObservations.filter(matchesPatient),
    teachBackResults: teachBackResults.filter(matchesPatient),
    careLoops: loops.filter(matchesPatient).map((loop) => ({ ...loop, oneTapApproved: approvedLoopIds.has(loop.id) })),
  };

  const reviewerIds = [
    ...new Set(
      sourceRows.escalations
        .map((row) => row.reviewedByUserId)
        .filter((id): id is string => Boolean(id))
    ),
  ];
  const reviewerRows = reviewerIds.length
    ? await db
        .select({ id: users.id, role: users.role })
        .from(users)
        .where(inArray(users.id, reviewerIds))
    : [];
  const reviewerRoles = new Map(reviewerRows.map((row) => [row.id, row.role]));

  const assembled = assembleResolutionLedger(
    mapResolutionLedgerInput(sourceRows, reviewerRoles, { from: query.from, to: query.to })
  );
  const patientIds = [...new Set(assembled.rows.map((row) => row.patientId))];
  const patients = await patientRepository.findByIds(patientIds);
  return { ...assembled, rows: attachPatientIdentities(assembled.rows, patients) };
}
