/**
 * Consent Repository (P1 B2C signup)
 * Versioned consent audit trail — ToS, privacy, TCPA voice/SMS, data processing.
 * TCPA consent is REQUIRED before any outbound call/SMS to a B2C-enrolled number.
 */

import { and, desc, eq, isNull } from 'drizzle-orm';
import { db } from '../db';
import { consents, consentAuditLog, type Consent, type NewConsent } from '../schema';
import { createLogger } from '../../../common/src/logger';

const logger = createLogger('consent-repository');

export type ConsentAuditEvent = 'opt_in' | 'opt_out' | 'verbal_consent' | 'third_party_consent';

class ConsentRepository {
    async record(consent: NewConsent): Promise<Consent> {
        const rows = await db.insert(consents).values(consent).returning();
        logger.info('Consent recorded', {
            type: consent.type,
            version: consent.version,
            userId: consent.userId ?? undefined,
            patientId: consent.patientId ?? undefined,
        });
        return rows[0];
    }

    /** Latest unrevoked consent of a type for a patient (e.g. tcpa_voice_sms gate). */
    async findActiveForPatient(patientId: string, type: string): Promise<Consent | null> {
        const rows = await db
            .select()
            .from(consents)
            .where(
                and(eq(consents.patientId, patientId), eq(consents.type, type), isNull(consents.revokedAt))
            )
            .orderBy(desc(consents.grantedAt))
            .limit(1);
        return rows[0] ?? null;
    }

    async revoke(id: string): Promise<void> {
        await db.update(consents).set({ revokedAt: new Date() }).where(eq(consents.id, id));
        logger.info('Consent revoked', { id });
    }

    /**
     * Pilot P1 (opt-out hardening): append a row to the consent audit log
     * (STOP / START keywords, verbal opt-out/consent with transcript reference).
     * Best-effort — never throws, so keyword handling can't fail on audit writes.
     */
    async logConsentEvent(params: {
        patientId: string;
        event: ConsentAuditEvent;
        channel: 'sms' | 'voice' | 'email';
        reason?: string;
        transcriptId?: string | null;
    }): Promise<void> {
        try {
            await db.insert(consentAuditLog).values({
                patientId: params.patientId,
                event: params.event,
                channel: params.channel,
                reason: params.reason ?? null,
                transcriptId: params.transcriptId ?? null,
            });
            logger.info('Consent audit event recorded', {
                patientId: params.patientId,
                event: params.event,
                channel: params.channel,
            });
        } catch (error) {
            logger.error('Failed to record consent audit event', error, {
                patientId: params.patientId,
                event: params.event,
            });
        }
    }
}

export const consentRepository = new ConsentRepository();
