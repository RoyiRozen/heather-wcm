/**
 * Early Access Lead Repository (P1 B2C)
 * Founding-family signups from /signup before the full funnel is enabled.
 */

import { eq, or } from 'drizzle-orm';
import { db } from '../db';
import { earlyAccessLeads, type EarlyAccessLead, type NewEarlyAccessLead } from '../schema';
import { createLogger } from '../../../common/src/logger';

const logger = createLogger('early-access-lead-repository');

class EarlyAccessLeadRepository {
    /** Existing lead with this email or phone (dedupe: one welcome SMS per person). */
    async findByEmailOrPhone(email: string, phone: string): Promise<EarlyAccessLead | null> {
        const rows = await db
            .select()
            .from(earlyAccessLeads)
            .where(or(eq(earlyAccessLeads.email, email), eq(earlyAccessLeads.phone, phone)))
            .limit(1);
        return rows[0] ?? null;
    }

    async create(lead: NewEarlyAccessLead): Promise<EarlyAccessLead> {
        const rows = await db.insert(earlyAccessLeads).values(lead).returning();
        logger.info('Early access lead captured', { id: rows[0].id });
        return rows[0];
    }

    async setWelcomeSmsStatus(id: string, status: string): Promise<void> {
        await db
            .update(earlyAccessLeads)
            .set({ welcomeSmsStatus: status })
            .where(eq(earlyAccessLeads.id, id));
    }
}

export const earlyAccessLeadRepository = new EarlyAccessLeadRepository();
