import { eq } from 'drizzle-orm';
import { db } from '../db';
import { motivationProfiles, type NewMotivationProfile, type MotivationProfile } from '../schema';

export const motivationProfileRepository = {
    /**
     * Find motivation profile by patient ID
     */
    async findByPatientId(patientId: string): Promise<MotivationProfile | undefined> {
        const result = await db
            .select()
            .from(motivationProfiles)
            .where(eq(motivationProfiles.patientId, patientId))
            .limit(1);

        return result[0];
    },

    /**
     * Create a new motivation profile
     */
    async create(profile: NewMotivationProfile): Promise<MotivationProfile> {
        const result = await db
            .insert(motivationProfiles)
            .values(profile)
            .returning();

        return result[0];
    },

    /**
     * Update a motivation profile
     */
    async update(id: string, updates: Partial<NewMotivationProfile>): Promise<MotivationProfile | undefined> {
        const result = await db
            .update(motivationProfiles)
            .set({ ...updates, lastUpdated: new Date() })
            .where(eq(motivationProfiles.id, id))
            .returning();

        return result[0];
    },

    /**
     * Find or create a motivation profile for a patient
     */
    async findOrCreate(patientId: string): Promise<MotivationProfile> {
        const existing = await this.findByPatientId(patientId);
        if (existing) {
            return existing;
        }

        return this.create({
            patientId,
            status: 'not_started',
            values: [],
            healthGoals: [],
            barriers: {},
        });
    }
};
