import { and, desc, eq, inArray, ne } from 'drizzle-orm';
import {
  clinicalConcernObservations,
  clinicalConcerns,
  db,
  type ClinicalConcern,
  type ClinicalConcernObservation,
} from '../db';

export type ClinicalConcernSeverity = 'healthy' | 'watch' | 'urgent' | 'emergency';
export type ClinicalConcernTrajectory = 'new' | 'worsening' | 'unchanged' | 'improving' | 'resolved';
export type ClinicalConcernStatus = 'active' | 'improving' | 'stable' | 'resolved';

export interface RecordClinicalConcernObservationInput {
  patientId: string;
  canonicalKey: string;
  category: string;
  title: string;
  trajectory: ClinicalConcernTrajectory;
  severity: ClinicalConcernSeverity;
  summary: string;
  baselineSummary?: string | null;
  observedAt: Date;
  source:
    | 'realtime_escalation'
    | 'realtime_symptom_report'
    | 'post_call_extractor'
    | 'sms_extractor'
    | 'admin_note'
    | 'clinician';
  createdBy: string;
  transcriptId?: string | null;
  escalationId?: string | null;
  evidence?: unknown[];
  structuredValue?: Record<string, unknown> | null;
}

export interface ClinicalConcernWithObservations extends ClinicalConcern {
  observations: ClinicalConcernObservation[];
}

export function canonicalizeConcernKey(value: string): string {
  const key = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 160);
  if (/swelling|edema|fluid-retention/.test(key)) return 'edema';
  if (/shortness-of-breath|dyspnea|breath(?:ing|less)/.test(key)) return 'dyspnea';
  if (/weight/.test(key)) return 'weight';
  if (/chest-(?:pain|pressure|tightness|discomfort)/.test(key)) return 'chest-pain';
  if (/dizz|lighthead|hypotens/.test(key)) return 'dizziness-hypotension';
  if (/fatigue|exhaust|functional-decline/.test(key)) return 'fatigue-functional-decline';
  if (/medication.*(?:adherence|missed|skip)|(?:adherence|missed-dose)/.test(key)) {
    return 'medication-adherence';
  }
  if (/medication.*(?:dose|dosing)|double-dose|overdose/.test(key)) return 'medication-dosing';
  return key;
}

function statusForTrajectory(trajectory: ClinicalConcernTrajectory): ClinicalConcernStatus {
  if (trajectory === 'resolved') return 'resolved';
  if (trajectory === 'improving') return 'improving';
  if (trajectory === 'unchanged') return 'stable';
  return 'active';
}

export class ClinicalConcernRepository {
  async recordObservation(
    input: RecordClinicalConcernObservationInput
  ): Promise<{ concern: ClinicalConcern; observation: ClinicalConcernObservation }> {
    const canonicalKey = canonicalizeConcernKey(input.canonicalKey || input.title);
    if (!canonicalKey) throw new Error('Clinical concern canonical key is required');

    return db.transaction(async (tx) => {
      const existing = await tx
        .select()
        .from(clinicalConcerns)
        .where(
          and(
            eq(clinicalConcerns.patientId, input.patientId),
            eq(clinicalConcerns.canonicalKey, canonicalKey)
          )
        )
        .limit(1);

      const status = statusForTrajectory(input.trajectory);
      const severity = input.trajectory === 'resolved' ? 'healthy' : input.severity;
      let concern = existing[0];
      let created = false;

      if (!concern) {
        const inserted = await tx
          .insert(clinicalConcerns)
          .values({
            patientId: input.patientId,
            canonicalKey,
            category: input.category,
            title: input.title,
            status,
            currentSeverity: severity,
            baselineSummary: input.baselineSummary ?? null,
            currentSummary: input.summary,
            firstObservedAt: input.observedAt,
            lastObservedAt: input.observedAt,
            resolvedAt: status === 'resolved' ? input.observedAt : null,
            createdAt: input.observedAt,
            updatedAt: input.observedAt,
          })
          .onConflictDoNothing({
            target: [clinicalConcerns.patientId, clinicalConcerns.canonicalKey],
          })
          .returning();
        concern = inserted[0];
        created = Boolean(concern);
        if (!concern) {
          const raced = await tx
            .select()
            .from(clinicalConcerns)
            .where(
              and(
                eq(clinicalConcerns.patientId, input.patientId),
                eq(clinicalConcerns.canonicalKey, canonicalKey)
              )
            )
            .limit(1);
          concern = raced[0];
        }
      }

      if (!concern) throw new Error('Failed to create or load clinical concern');

      // Extraction can finish after a newer realtime observation. Preserve the
      // newest aggregate state while still appending the older immutable evidence.
      if (!created && input.observedAt.getTime() >= concern.lastObservedAt.getTime()) {
        const updated = await tx
          .update(clinicalConcerns)
          .set({
            category: input.category,
            title: input.title,
            status,
            currentSeverity: severity,
            baselineSummary: input.baselineSummary ?? concern.baselineSummary,
            currentSummary: input.summary,
            lastObservedAt: input.observedAt,
            resolvedAt: status === 'resolved' ? input.observedAt : null,
            updatedAt: input.observedAt,
          })
          .where(eq(clinicalConcerns.id, concern.id))
          .returning();
        concern = updated[0];
      }

      const observations = await tx
        .insert(clinicalConcernObservations)
        .values({
          concernId: concern.id,
          patientId: input.patientId,
          transcriptId: input.transcriptId ?? null,
          escalationId: input.escalationId ?? null,
          source: input.source,
          trajectory: input.trajectory,
          severity,
          summary: input.summary,
          evidence: input.evidence ?? [],
          structuredValue: input.structuredValue ?? null,
          observedAt: input.observedAt,
          createdBy: input.createdBy,
          createdAt: new Date(),
        })
        .returning();

      return { concern, observation: observations[0] };
    });
  }

  async findById(concernId: string): Promise<ClinicalConcern | undefined> {
    const rows = await db
      .select()
      .from(clinicalConcerns)
      .where(eq(clinicalConcerns.id, concernId))
      .limit(1);
    return rows[0];
  }

  /**
   * Clinician resolved the linked escalation from the dashboard → the concern
   * is resolved too, through the normal recordObservation edge (trajectory
   * 'resolved' sets status resolved), so the memory agenda stops carrying it.
   * No-op when the concern does not exist or is already resolved.
   */
  async resolveByEscalationId(params: {
    concernId: string;
    escalationId: string;
    createdBy: string;
  }): Promise<ClinicalConcern | undefined> {
    const concern = await this.findById(params.concernId);
    if (!concern || concern.status === 'resolved') return concern;
    const { concern: updated } = await this.recordObservation({
      patientId: concern.patientId,
      canonicalKey: concern.canonicalKey,
      category: concern.category,
      title: concern.title,
      trajectory: 'resolved',
      severity: 'healthy',
      summary: 'Resolved by clinician from the dashboard',
      observedAt: new Date(),
      source: 'clinician',
      createdBy: params.createdBy,
      escalationId: params.escalationId,
    });
    return updated;
  }

  /**
   * An admin restarted the patient's journey: close the concern through the
   * same 'resolved' edge so Heather's agenda stops raising it as "last time you
   * mentioned". The concern and its observations stay; a new mention reopens it.
   */
  async resolveForJourneyRestart(params: {
    concernId: string;
    createdBy: string;
  }): Promise<ClinicalConcern | undefined> {
    const concern = await this.findById(params.concernId);
    if (!concern || concern.status === 'resolved') return concern;
    const { concern: updated } = await this.recordObservation({
      patientId: concern.patientId,
      canonicalKey: concern.canonicalKey,
      category: concern.category,
      title: concern.title,
      trajectory: 'resolved',
      severity: 'healthy',
      summary: 'Closed: patient journey restarted by an admin.',
      observedAt: new Date(),
      source: 'clinician',
      createdBy: params.createdBy,
    });
    return updated;
  }

  async findActiveByPatientId(patientId: string): Promise<ClinicalConcern[]> {
    return db
      .select()
      .from(clinicalConcerns)
      .where(and(eq(clinicalConcerns.patientId, patientId), ne(clinicalConcerns.status, 'resolved')))
      .orderBy(desc(clinicalConcerns.lastObservedAt));
  }

  async findByPatientId(patientId: string): Promise<ClinicalConcern[]> {
    return db
      .select()
      .from(clinicalConcerns)
      .where(eq(clinicalConcerns.patientId, patientId))
      .orderBy(desc(clinicalConcerns.lastObservedAt));
  }

  /** Observations written during one call — the post-call note lists them. */
  async findObservationsByTranscriptId(
    transcriptId: string
  ): Promise<ClinicalConcernObservation[]> {
    return db
      .select()
      .from(clinicalConcernObservations)
      .where(eq(clinicalConcernObservations.transcriptId, transcriptId))
      .orderBy(desc(clinicalConcernObservations.observedAt));
  }

  async findObservationsByConcernId(
    concernId: string,
    limit = 50
  ): Promise<ClinicalConcernObservation[]> {
    return db
      .select()
      .from(clinicalConcernObservations)
      .where(eq(clinicalConcernObservations.concernId, concernId))
      .orderBy(desc(clinicalConcernObservations.observedAt))
      .limit(limit);
  }

  async findByPatientIdWithRecentObservations(
    patientId: string,
    options: { includeResolved?: boolean; observationsPerConcern?: number } = {}
  ): Promise<ClinicalConcernWithObservations[]> {
    const concerns = options.includeResolved
      ? await this.findByPatientId(patientId)
      : await this.findActiveByPatientId(patientId);
    if (concerns.length === 0) return [];

    const observations = await db
      .select()
      .from(clinicalConcernObservations)
      .where(inArray(clinicalConcernObservations.concernId, concerns.map((concern) => concern.id)))
      .orderBy(desc(clinicalConcernObservations.observedAt));
    const limit = options.observationsPerConcern ?? 20;

    return concerns.map((concern) => ({
      ...concern,
      observations: observations
        .filter((observation) => observation.concernId === concern.id)
        .slice(0, limit),
    }));
  }
}

export const clinicalConcernRepository = new ClinicalConcernRepository();
