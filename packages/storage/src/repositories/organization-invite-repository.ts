/**
 * Organization Invite Repository (doc 12 follow-up)
 * Email invites into an org, claimed automatically at register/login.
 */

import { randomBytes } from 'crypto';
import { and, eq, gt } from 'drizzle-orm';
import { db } from '../db';
import {
  organizationInvites,
  type OrganizationInvite,
} from '../schema';
import { createLogger } from '../../../common/src/logger';

const logger = createLogger('organization-invite-repository');

const INVITE_TTL_DAYS = 14;

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

class OrganizationInviteRepository {
  /**
   * Create a pending invite, or refresh the existing pending one for the same
   * (org, email) — new token + expiry, updated role/inviter.
   */
  async createOrRefresh(opts: {
    organizationId: string;
    email: string;
    role: string;
    invitedByUserId?: string | null;
  }): Promise<OrganizationInvite> {
    const email = normalizeEmail(opts.email);
    const token = randomBytes(24).toString('hex');
    const expiresAt = new Date(Date.now() + INVITE_TTL_DAYS * 24 * 60 * 60 * 1000);

    const existing = await db
      .select()
      .from(organizationInvites)
      .where(
        and(
          eq(organizationInvites.organizationId, opts.organizationId),
          eq(organizationInvites.email, email),
          eq(organizationInvites.status, 'pending')
        )
      )
      .limit(1);

    if (existing[0]) {
      const rows = await db
        .update(organizationInvites)
        .set({ token, expiresAt, role: opts.role, invitedByUserId: opts.invitedByUserId ?? null })
        .where(eq(organizationInvites.id, existing[0].id))
        .returning();
      logger.info('Organization invite refreshed', {
        organizationId: opts.organizationId,
        inviteId: rows[0].id,
      });
      return rows[0];
    }

    const rows = await db
      .insert(organizationInvites)
      .values({
        organizationId: opts.organizationId,
        email,
        role: opts.role,
        token,
        status: 'pending',
        invitedByUserId: opts.invitedByUserId ?? null,
        expiresAt,
      })
      .returning();
    logger.info('Organization invite created', {
      organizationId: opts.organizationId,
      inviteId: rows[0].id,
    });
    return rows[0];
  }

  /** Pending, unexpired invites for an email (claimed at register/login). */
  async findClaimableByEmail(email: string): Promise<OrganizationInvite[]> {
    return db
      .select()
      .from(organizationInvites)
      .where(
        and(
          eq(organizationInvites.email, normalizeEmail(email)),
          eq(organizationInvites.status, 'pending'),
          gt(organizationInvites.expiresAt, new Date())
        )
      );
  }

  async listPendingByOrganization(organizationId: string): Promise<OrganizationInvite[]> {
    return db
      .select()
      .from(organizationInvites)
      .where(
        and(
          eq(organizationInvites.organizationId, organizationId),
          eq(organizationInvites.status, 'pending')
        )
      );
  }

  async markAccepted(id: string, acceptedUserId: string): Promise<void> {
    await db
      .update(organizationInvites)
      .set({ status: 'accepted', acceptedAt: new Date(), acceptedUserId })
      .where(eq(organizationInvites.id, id));
  }

  async revoke(id: string, organizationId: string): Promise<boolean> {
    const rows = await db
      .update(organizationInvites)
      .set({ status: 'revoked' })
      .where(
        and(
          eq(organizationInvites.id, id),
          eq(organizationInvites.organizationId, organizationId),
          eq(organizationInvites.status, 'pending')
        )
      )
      .returning();
    return rows.length > 0;
  }
}

export const organizationInviteRepository = new OrganizationInviteRepository();
