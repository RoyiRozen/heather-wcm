/**
 * Escalation Target Repository (P0 commercial foundations)
 * Per-patient escalation recipients for the B2C plan: family seats (in priority
 * order) and an optional self-provided clinician contact.
 *
 * Pilot/org patients keep the existing on-call clinician paging path — this
 * table is only consulted when family routing is enabled (FEATURE_FAMILY_ESCALATIONS).
 */

import { and, asc, eq } from 'drizzle-orm';
import { db } from '../db';
import { escalationTargets, type EscalationTarget, type NewEscalationTarget } from '../schema';
import { createLogger } from '../../../common/src/logger';

const logger = createLogger('escalation-target-repository');

class EscalationTargetRepository {
    /** Active targets for a patient, highest priority first (priorityOrder asc). */
    async listActiveForPatient(patientId: string): Promise<EscalationTarget[]> {
        try {
            return await db
                .select()
                .from(escalationTargets)
                .where(
                    and(eq(escalationTargets.patientId, patientId), eq(escalationTargets.active, true))
                )
                .orderBy(asc(escalationTargets.priorityOrder), asc(escalationTargets.createdAt));
        } catch (error) {
            // Never let target lookup break an escalation path — callers fall back
            // to the clinician page when the list is empty.
            logger.error('Error listing escalation targets', error, { patientId });
            return [];
        }
    }

    async findById(id: string): Promise<EscalationTarget | null> {
        const rows = await db
            .select()
            .from(escalationTargets)
            .where(eq(escalationTargets.id, id))
            .limit(1);
        return rows[0] ?? null;
    }

    async create(target: NewEscalationTarget): Promise<EscalationTarget> {
        const rows = await db.insert(escalationTargets).values(target).returning();
        logger.info('Escalation target created', {
            patientId: target.patientId,
            kind: target.kind,
        });
        return rows[0];
    }

    async deactivate(id: string): Promise<void> {
        await db
            .update(escalationTargets)
            .set({ active: false, updatedAt: new Date() })
            .where(eq(escalationTargets.id, id));
        logger.info('Escalation target deactivated', { id });
    }

    /**
     * Block 11: the ONE active caregiver designated at enrollment as the person
     * Heather calls instead of the patient. null when the patient is their own
     * contact (the default for everyone).
     */
    async findPrimaryContact(patientId: string): Promise<EscalationTarget | null> {
        const rows = await db
            .select()
            .from(escalationTargets)
            .where(
                and(
                    eq(escalationTargets.patientId, patientId),
                    eq(escalationTargets.active, true),
                    eq(escalationTargets.isPrimaryContact, true)
                )
            )
            .limit(1);
        return rows[0] ?? null;
    }

    /**
     * Block 11: make `targetId` the primary contact (clearing any other) or, with
     * null, make the patient their own contact again. Transactional so two
     * primaries can never coexist even under concurrent edits (the 0083 partial
     * unique index is the backstop). `consent` records the enrolling clinician's
     * attestation that the patient agreed Heather may discuss their care with
     * this person; it is required to turn the toggle ON.
     */
    async setPrimaryContact(
        patientId: string,
        targetId: string | null,
        options?: { relationshipToPatient?: string | null; consent?: boolean }
    ): Promise<EscalationTarget | null> {
        return db.transaction(async (tx) => {
            await tx
                .update(escalationTargets)
                .set({ isPrimaryContact: false, updatedAt: new Date() })
                .where(
                    and(
                        eq(escalationTargets.patientId, patientId),
                        eq(escalationTargets.isPrimaryContact, true)
                    )
                );
            if (!targetId) {
                logger.info('Primary contact cleared; patient is their own contact', { patientId });
                return null;
            }
            const rows = await tx
                .update(escalationTargets)
                .set({
                    isPrimaryContact: true,
                    primaryContactConsentAt: options?.consent ? new Date() : null,
                    ...(options?.relationshipToPatient !== undefined
                        ? { relationshipToPatient: options.relationshipToPatient }
                        : {}),
                    updatedAt: new Date(),
                })
                .where(
                    and(
                        eq(escalationTargets.id, targetId),
                        eq(escalationTargets.patientId, patientId),
                        eq(escalationTargets.active, true)
                    )
                )
                .returning();
            logger.info('Primary contact set', { patientId, targetId, found: rows.length > 0 });
            return rows[0] ?? null;
        });
    }
}

export const escalationTargetRepository = new EscalationTargetRepository();
