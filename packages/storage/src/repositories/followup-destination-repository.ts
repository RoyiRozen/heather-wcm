/**
 * Follow-up destination configuration (0105, FEATURE_ED_TRANSITIONS).
 *
 * Destinations are organization-owned routing targets. This repository keeps
 * the future admin editor and routing reader on the same ordered data source;
 * deactivation is soft so historical requirement routing remains explainable.
 */
import { and, asc, eq } from 'drizzle-orm';
import {
  db,
  followupDestinations,
  type FollowupDestination,
  type NewFollowupDestination,
} from '../db';

class FollowupDestinationRepository {
  async listActiveForOrg(organizationId: string): Promise<FollowupDestination[]> {
    return db
      .select()
      .from(followupDestinations)
      .where(
        and(
          eq(followupDestinations.organizationId, organizationId),
          eq(followupDestinations.isActive, true)
        )
      )
      .orderBy(asc(followupDestinations.priorityOrder));
  }

  async listForOrg(organizationId: string): Promise<FollowupDestination[]> {
    return db
      .select()
      .from(followupDestinations)
      .where(eq(followupDestinations.organizationId, organizationId))
      .orderBy(asc(followupDestinations.priorityOrder));
  }

  async getById(id: string): Promise<FollowupDestination | undefined> {
    const [row] = await db
      .select()
      .from(followupDestinations)
      .where(eq(followupDestinations.id, id))
      .limit(1);
    return row;
  }

  async create(data: NewFollowupDestination): Promise<FollowupDestination> {
    const [row] = await db.insert(followupDestinations).values(data).returning();
    return row;
  }

  async update(
    id: string,
    patch: Partial<Omit<NewFollowupDestination, 'id' | 'organizationId' | 'createdAt'>>
  ): Promise<FollowupDestination | undefined> {
    const [row] = await db
      .update(followupDestinations)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(followupDestinations.id, id))
      .returning();
    return row;
  }

  async deactivate(id: string): Promise<FollowupDestination | undefined> {
    const [row] = await db
      .update(followupDestinations)
      .set({ isActive: false, updatedAt: new Date() })
      .where(eq(followupDestinations.id, id))
      .returning();
    return row;
  }
}

export const followupDestinationRepository = new FollowupDestinationRepository();
