/**
 * Durable dashboard notifications (Protocol step 8 — Review & feedback).
 *
 * Role-addressed pings that survive until the recipient logs in — unlike the
 * CC-11 WS event + 15-minute poll buffer. One row per event; each reader is
 * appended to read_by_user_ids so the two developers share a notification.
 */
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { createLogger } from '../../../common/src/logger';
import {
  dashboardNotifications,
  db,
  type DashboardNotification,
  type NewDashboardNotification,
} from '../db';

const logger = createLogger('dashboard-notification-repository');

export class DashboardNotificationRepository {
  /** Create a durable notification. Never throws — pings must not break saves. */
  async create(input: NewDashboardNotification): Promise<DashboardNotification | null> {
    try {
      const [row] = await db.insert(dashboardNotifications).values(input).returning();
      return row ?? null;
    } catch (error) {
      logger.warn('Failed to persist dashboard notification', {
        type: input.type,
        error: (error as Error)?.message,
      });
      return null;
    }
  }

  /**
   * Notifications addressed to a role, newest first. Admins read the
   * developer and care-team feeds too (an admin is always a superset).
   *
   * `organizationIds` (a scoped user's orgs) hides patient notifications from
   * other orgs: a row that names a patient (payload.patientId) is returned only
   * when its payload.organizationId is in scope. Rows about no patient
   * (developer pings) are unaffected. Omit for unscoped/platform users.
   */
  async listForRole(
    role: string,
    options: { limit?: number; organizationIds?: string[] } = {}
  ): Promise<DashboardNotification[]> {
    const limit = Math.min(100, Math.max(1, options.limit ?? 30));
    const roles = role === 'admin' ? ['developer', 'admin', 'case_manager'] : [role];
    const roleFilter = sql`${dashboardNotifications.recipientRole} = ANY(${sql.raw(`ARRAY[${roles.map((r) => `'${r}'`).join(',')}]`)})`;
    const orgIds = options.organizationIds;
    const orgFilter = orgIds
      ? orgIds.length > 0
        ? sql`(NOT (${dashboardNotifications.payload} ? 'patientId') OR ${inArray(
            sql`${dashboardNotifications.payload}->>'organizationId'`,
            orgIds
          )})`
        : sql`NOT (${dashboardNotifications.payload} ? 'patientId')`
      : undefined;
    return db
      .select()
      .from(dashboardNotifications)
      .where(orgFilter ? and(roleFilter, orgFilter) : roleFilter)
      .orderBy(desc(dashboardNotifications.createdAt))
      .limit(limit);
  }

  /** Idempotency guard for the ED teach-back second-reader notification. */
  async hasTeachBackReview(transcriptId: string, itemKey: string): Promise<boolean> {
    const [existing] = await db
      .select({ id: dashboardNotifications.id })
      .from(dashboardNotifications)
      .where(
        and(
          eq(dashboardNotifications.type, 'teach_back_review'),
          sql`${dashboardNotifications.payload}->>'transcriptId' = ${transcriptId}`,
          sql`${dashboardNotifications.payload}->>'itemKey' = ${itemKey}`
        )
      )
      .limit(1);
    return Boolean(existing);
  }

  /**
   * Has a promise-at-risk bell already been raised for this action?
   *
   * ONE notification per handoff, forever — the sweep that raises them runs
   * every few minutes, so without this dedupe a single unkept promise would
   * ring the bell on every pass. Mirrors `hasTeachBackReview`: the payload is
   * the key, so no new column is needed.
   */
  async hasPromiseAtRisk(actionId: string): Promise<boolean> {
    const [existing] = await db
      .select({ id: dashboardNotifications.id })
      .from(dashboardNotifications)
      .where(
        and(
          eq(dashboardNotifications.type, 'promise_at_risk'),
          sql`${dashboardNotifications.payload}->>'actionId' = ${actionId}`
        )
      )
      .limit(1);
    return Boolean(existing);
  }

  /** Mark one notification read by a user (idempotent). */
  async markRead(id: string, userId: string): Promise<void> {
    await db
      .update(dashboardNotifications)
      .set({
        readByUserIds: sql`(
          CASE WHEN ${dashboardNotifications.readByUserIds} @> ${JSON.stringify([userId])}::jsonb
               THEN ${dashboardNotifications.readByUserIds}
               ELSE ${dashboardNotifications.readByUserIds} || ${JSON.stringify([userId])}::jsonb
          END
        )`,
      })
      .where(eq(dashboardNotifications.id, id));
  }

  /** Mark everything addressed to this role read by a user. */
  async markAllRead(role: string, userId: string): Promise<void> {
    const roles = role === 'admin' ? ['developer', 'admin', 'case_manager'] : [role];
    await db
      .update(dashboardNotifications)
      .set({
        readByUserIds: sql`(
          CASE WHEN ${dashboardNotifications.readByUserIds} @> ${JSON.stringify([userId])}::jsonb
               THEN ${dashboardNotifications.readByUserIds}
               ELSE ${dashboardNotifications.readByUserIds} || ${JSON.stringify([userId])}::jsonb
          END
        )`,
      })
      .where(
        and(
          sql`${dashboardNotifications.recipientRole} = ANY(${sql.raw(`ARRAY[${roles.map((r) => `'${r}'`).join(',')}]`)})`,
          sql`NOT (${dashboardNotifications.readByUserIds} @> ${JSON.stringify([userId])}::jsonb)`
        )
      );
  }
}

export const dashboardNotificationRepository = new DashboardNotificationRepository();
