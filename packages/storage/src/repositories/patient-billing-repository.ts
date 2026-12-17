/**
 * Patient billing repository — CCM/RPM shadow-billing months.
 *
 * Gathers the recorded facts for one patient-month (call minutes, SMS
 * touches, weight-reading days, care-plan overlap) and persists the
 * deterministic evaluation produced by `lib/ccm-requirements.ts`.
 *
 * Minutes come ONLY from `call_records.duration` on completed calls — we do
 * not estimate time for SMS (surfaced as touches instead) and we never
 * fabricate durations. Reading days come from `weight_logs`, which is fed
 * exclusively by the `evaluateWeightLogForPatient` chokepoint, so implausible
 * readings never reach billing.
 */

import { and, asc, eq, gt, gte, isNotNull, lt, sql } from 'drizzle-orm';
import { createLogger } from '../../../common/src/logger';
import {
  callRecords,
  db,
  patientBillingMonths,
  patients,
  patientProtocols,
  transcripts,
  weightLogs,
  type NewPatientBillingMonth,
  type PatientBillingMonth,
} from '../db';
import type { BillingMonthInputs } from '../lib/ccm-requirements';

const logger = createLogger('patient-billing-repository');

const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

export interface BillingMonthSources {
  callRecordIds: string[];
  transcriptIds: string[];
  weightLogIds: string[];
}

export interface GatheredBillingMonth {
  inputs: BillingMonthInputs;
  sources: BillingMonthSources;
}

export function isValidBillingMonth(month: string): boolean {
  return MONTH_PATTERN.test(month);
}

/** UTC [start, end) bounds for a `YYYY-MM` month. */
export function billingMonthBounds(month: string): { start: Date; end: Date } {
  if (!isValidBillingMonth(month)) {
    throw new Error(`Invalid billing month (expected YYYY-MM): ${month}`);
  }
  const [year, monthNumber] = month.split('-').map(Number);
  return {
    start: new Date(Date.UTC(year, monthNumber - 1, 1)),
    end: new Date(Date.UTC(year, monthNumber, 1)),
  };
}

export function formatBillingMonth(date: Date): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

export class PatientBillingRepository {
  /** Collect the recorded facts for one patient-month. Read-only. */
  async gatherMonthInputs(patientId: string, month: string): Promise<GatheredBillingMonth> {
    const { start, end } = billingMonthBounds(month);

    const [calls, monthTranscripts, monthWeightLogs, firstReadingRow, carePlanRow] =
      await Promise.all([
        db
          .select({
            id: callRecords.id,
            duration: callRecords.duration,
          })
          .from(callRecords)
          .where(
            and(
              eq(callRecords.patientId, patientId),
              isNotNull(callRecords.completedAt),
              gte(callRecords.completedAt, start),
              lt(callRecords.completedAt, end),
              isNotNull(callRecords.duration),
              gt(callRecords.duration, 0)
            )
          ),
        db
          .select({
            id: transcripts.id,
            channel: transcripts.channel,
            conversationId: transcripts.conversationId,
          })
          .from(transcripts)
          .where(
            and(
              eq(transcripts.patientId, patientId),
              gte(transcripts.startedAt, start),
              lt(transcripts.startedAt, end)
            )
          ),
        db
          .select({ id: weightLogs.id, loggedAt: weightLogs.loggedAt })
          .from(weightLogs)
          .where(
            and(
              eq(weightLogs.patientId, patientId),
              gte(weightLogs.loggedAt, start),
              lt(weightLogs.loggedAt, end)
            )
          ),
        db
          .select({ loggedAt: weightLogs.loggedAt })
          .from(weightLogs)
          .where(eq(weightLogs.patientId, patientId))
          .orderBy(asc(weightLogs.loggedAt))
          .limit(1),
        // Care-plan proxy: a protocol whose [startDate, completedAt ?? now)
        // interval overlaps the month.
        db
          .select({ id: patientProtocols.id })
          .from(patientProtocols)
          .where(
            and(
              eq(patientProtocols.patientId, patientId),
              lt(patientProtocols.startDate, end),
              sql`(${patientProtocols.completedAt} IS NULL OR ${patientProtocols.completedAt} >= ${start})`
            )
          )
          .limit(1),
      ]);

    const totalSeconds = calls.reduce((sum, row) => sum + (row.duration ?? 0), 0);
    const interactiveMinutes = Math.round((totalSeconds / 60) * 10) / 10;

    const smsConversationIds = new Set<string>();
    for (const row of monthTranscripts) {
      if (row.channel === 'sms') smsConversationIds.add(row.conversationId);
    }

    const readingDays = new Set<string>();
    for (const row of monthWeightLogs) {
      readingDays.add(row.loggedAt.toISOString().slice(0, 10));
    }

    const firstReadingAt = firstReadingRow[0]?.loggedAt ?? null;
    const firstReadingMonth = firstReadingAt ? formatBillingMonth(firstReadingAt) : null;

    return {
      inputs: {
        month,
        interactiveMinutes,
        interactiveContacts: calls.length,
        smsTouches: smsConversationIds.size,
        weightReadingDays: readingDays.size,
        firstReadingInMonth: firstReadingMonth === month,
        firstReadingMonth,
        carePlanActiveInMonth: carePlanRow.length > 0,
      },
      sources: {
        callRecordIds: calls.map((row) => row.id),
        transcriptIds: monthTranscripts.map((row) => row.id),
        weightLogIds: monthWeightLogs.map((row) => row.id),
      },
    };
  }

  /** Idempotent upsert keyed on (patient_id, month). */
  async upsertMonth(data: NewPatientBillingMonth): Promise<PatientBillingMonth> {
    const rows = await db
      .insert(patientBillingMonths)
      .values(data)
      .onConflictDoUpdate({
        target: [patientBillingMonths.patientId, patientBillingMonths.month],
        set: {
          interactiveMinutes: data.interactiveMinutes,
          interactiveContacts: data.interactiveContacts,
          smsTouches: data.smsTouches,
          weightReadingDays: data.weightReadingDays,
          evaluation: data.evaluation,
          readyCptCodes: data.readyCptCodes,
          estShadowDollars: data.estShadowDollars,
          note: data.note,
          sources: data.sources,
          catalogVersion: data.catalogVersion,
          generatedAt: data.generatedAt ?? new Date(),
          updatedAt: new Date(),
        },
      })
      .returning();

    logger.info('Upserted patient billing month', {
      patientId: data.patientId,
      month: data.month,
      readyCptCodes: data.readyCptCodes,
    });

    return rows[0];
  }

  async findByPatientAndMonth(
    patientId: string,
    month: string
  ): Promise<PatientBillingMonth | null> {
    const rows = await db
      .select()
      .from(patientBillingMonths)
      .where(
        and(eq(patientBillingMonths.patientId, patientId), eq(patientBillingMonths.month, month))
      )
      .limit(1);
    return rows[0] ?? null;
  }

  /** Persisted rows for a month, joined with patient identity for list UIs. */
  async listForMonth(month: string): Promise<
    Array<{
      row: PatientBillingMonth;
      patient: {
        id: string;
        firstName: string | null;
        lastName: string | null;
        mrn: string | null;
        organizationId: string | null;
      };
    }>
  > {
    const rows = await db
      .select({
        row: patientBillingMonths,
        patientId: patients.id,
        firstName: patients.firstName,
        lastName: patients.lastName,
        mrn: patients.mrn,
        organizationId: patients.organizationId,
      })
      .from(patientBillingMonths)
      .innerJoin(patients, eq(patients.id, patientBillingMonths.patientId))
      .where(eq(patientBillingMonths.month, month));

    return rows.map((r) => ({
      row: r.row,
      patient: {
        id: r.patientId,
        firstName: r.firstName,
        lastName: r.lastName,
        mrn: r.mrn,
        organizationId: r.organizationId,
      },
    }));
  }

  /** Patients with any completed-call activity in the month (candidates for evaluation). */
  async findPatientsWithActivity(month: string): Promise<string[]> {
    const { start, end } = billingMonthBounds(month);
    const rows = await db
      .selectDistinct({ patientId: callRecords.patientId })
      .from(callRecords)
      .where(
        and(
          isNotNull(callRecords.completedAt),
          gte(callRecords.completedAt, start),
          lt(callRecords.completedAt, end),
          isNotNull(callRecords.duration),
          gt(callRecords.duration, 0)
        )
      );
    return rows.map((row) => row.patientId);
  }
}

export const patientBillingRepository = new PatientBillingRepository();
