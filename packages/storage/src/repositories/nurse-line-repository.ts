/**
 * Nurse line storage (migration 0122, FEATURE_NURSE_LIVE_CALLS).
 *
 * `nurse_line_patients`: the per-patient "Nurse takes the calls" switch (row = on).
 * `nurse_line_calls`: one row per answered call that used the nurse line. Every
 * state change is a compare-and-set from 'ringing', so a nurse pressing 1, the
 * hold timeout, the patient hanging up and a voicemail verdict can race and only
 * one of them wins. Written only by apps/api/src/lib/nurse-line/runner.ts.
 */

import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import {
  db,
  nurseLineCalls,
  nurseLinePatients,
  type NurseLineCall,
  type NurseLineCallState,
} from '../db';

export type NurseLineFinalState = Exclude<NurseLineCallState, 'ringing'>;

export class NurseLineRepository {
  async isEnabledForPatient(patientId: string): Promise<boolean> {
    const rows = await db
      .select({ patientId: nurseLinePatients.patientId })
      .from(nurseLinePatients)
      .where(eq(nurseLinePatients.patientId, patientId))
      .limit(1);
    return rows.length > 0;
  }

  /** Turn the switch on (insert, idempotent) or off (delete). */
  async setForPatient(patientId: string, on: boolean, userId?: string | null): Promise<void> {
    if (on) {
      await db
        .insert(nurseLinePatients)
        .values({ patientId, enabledByUserId: userId ?? null })
        .onConflictDoNothing({ target: nurseLinePatients.patientId });
      return;
    }
    await db.delete(nurseLinePatients).where(eq(nurseLinePatients.patientId, patientId));
  }

  /**
   * Open the row for an answered patient call. One row per Twilio CallSid: a
   * second TwiML request for the same call returns null (insert skipped), so a
   * retried webhook never rings the nurses twice.
   */
  async openCall(input: {
    patientId: string;
    organizationId: string | null;
    patientCallSid: string;
    sessionId: string | null;
    fallbackPath: string;
  }): Promise<NurseLineCall | null> {
    const rows = await db
      .insert(nurseLineCalls)
      .values({
        patientId: input.patientId,
        organizationId: input.organizationId,
        patientCallSid: input.patientCallSid,
        sessionId: input.sessionId,
        fallbackPath: input.fallbackPath,
      })
      .onConflictDoNothing({ target: nurseLineCalls.patientCallSid })
      .returning();
    return rows[0] ?? null;
  }

  async findByPatientCallSid(patientCallSid: string): Promise<NurseLineCall | null> {
    const rows = await db
      .select()
      .from(nurseLineCalls)
      .where(eq(nurseLineCalls.patientCallSid, patientCallSid))
      .limit(1);
    return rows[0] ?? null;
  }

  async latestForPatient(patientId: string): Promise<NurseLineCall | null> {
    const rows = await db
      .select()
      .from(nurseLineCalls)
      .where(eq(nurseLineCalls.patientId, patientId))
      .orderBy(desc(nurseLineCalls.createdAt))
      .limit(1);
    return rows[0] ?? null;
  }

  /** The nurse legs that were actually placed (sids + count). */
  async recordNurseLegs(id: string, nurseCallSids: string[]): Promise<void> {
    await db
      .update(nurseLineCalls)
      .set({ nurseCallSids, nursesRung: nurseCallSids.length, updatedAt: new Date() })
      .where(eq(nurseLineCalls.id, id));
  }

  /** One nurse leg ended without taking the call. Returns the updated row. */
  async countNurseLegEnded(id: string): Promise<NurseLineCall | null> {
    const rows = await db
      .update(nurseLineCalls)
      .set({ nurseLegsEnded: sql`${nurseLineCalls.nurseLegsEnded} + 1`, updatedAt: new Date() })
      .where(eq(nurseLineCalls.id, id))
      .returning();
    return rows[0] ?? null;
  }

  /**
   * Compare-and-set out of 'ringing'. Returns the updated row when this caller
   * won, null when the row had already left 'ringing'.
   */
  async leaveRinging(
    id: string,
    to: NurseLineFinalState,
    extra: { endReason?: string; connectedNurseLast4?: string | null } = {}
  ): Promise<NurseLineCall | null> {
    const now = new Date();
    const rows = await db
      .update(nurseLineCalls)
      .set({
        state: to,
        updatedAt: now,
        ...(extra.endReason ? { endReason: extra.endReason.slice(0, 32) } : {}),
        ...(to === 'connected'
          ? { connectedAt: now, connectedNurseLast4: extra.connectedNurseLast4 ?? null }
          : {}),
      })
      .where(and(eq(nurseLineCalls.id, id), eq(nurseLineCalls.state, 'ringing')))
      .returning();
    return rows[0] ?? null;
  }

  /** The patient's call is over: stamp it once. */
  async markEnded(id: string): Promise<void> {
    await db
      .update(nurseLineCalls)
      .set({ endedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(nurseLineCalls.id, id), isNull(nurseLineCalls.endedAt)));
  }
}

export const nurseLineRepository = new NurseLineRepository();
