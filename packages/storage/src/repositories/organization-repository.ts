/**
 * Organization Repository (P0 commercial foundations)
 * Tenants: individual (B2C family), practice, health_system — plus membership.
 */

import { and, eq, sql } from 'drizzle-orm';
import { db } from '../db';
import {
    organizations,
    organizationMembers,
    patients,
    users,
    type Organization,
    type OrganizationMember,
} from '../schema';
import { createLogger } from '../../../common/src/logger';

const logger = createLogger('organization-repository');

class OrganizationRepository {
    async create(opts: { type: string; name: string }): Promise<Organization> {
        const rows = await db
            .insert(organizations)
            .values({ type: opts.type, name: opts.name })
            .returning();
        logger.info('Organization created', { id: rows[0].id, type: opts.type });
        return rows[0];
    }

    async getById(id: string): Promise<Organization | null> {
        const rows = await db.select().from(organizations).where(eq(organizations.id, id)).limit(1);
        return rows[0] ?? null;
    }

    async findBySlug(slug: string): Promise<Organization | null> {
        const rows = await db
            .select()
            .from(organizations)
            .where(eq(organizations.slug, slug))
            .limit(1);
        return rows[0] ?? null;
    }

    async updateOrganization(
        id: string,
        data: Partial<Pick<Organization, 'name' | 'type' | 'slug' | 'brandName' | 'logoUrl' | 'isActive'>>
    ): Promise<Organization | null> {
        const rows = await db
            .update(organizations)
            .set({ ...data, updatedAt: new Date() })
            .where(eq(organizations.id, id))
            .returning();
        return rows[0] ?? null;
    }

    /** Orgs with member + patient counts, for the admin Organizations view. */
    async listAllWithCounts(): Promise<
        Array<Organization & { memberCount: number; patientCount: number }>
    > {
        // Correlated subqueries via raw sql`` are unsafe here: drizzle does not
        // table-qualify bare column references inside an interpolated
        // template, so `organizationMembers.organizationId = organizations.id`
        // rendered as unqualified `"organization_id" = "id"`, which Postgres
        // resolved against the nearest table in scope (organization_members
        // itself) instead of correlating to the outer organizations row —
        // every count silently came back 0. Aggregate with explicit GROUP BY
        // + LEFT JOIN instead, which drizzle qualifies correctly.
        const memberCounts = await db
            .select({
                organizationId: organizationMembers.organizationId,
                count: sql<number>`count(*)::int`,
            })
            .from(organizationMembers)
            .where(eq(organizationMembers.status, 'active'))
            .groupBy(organizationMembers.organizationId);

        const patientCounts = await db
            .select({
                organizationId: patients.organizationId,
                count: sql<number>`count(*)::int`,
            })
            .from(patients)
            .groupBy(patients.organizationId);

        const memberCountByOrg = new Map(memberCounts.map((row) => [row.organizationId, row.count]));
        const patientCountByOrg = new Map(
            patientCounts
                .filter((row): row is { organizationId: string; count: number } => row.organizationId !== null)
                .map((row) => [row.organizationId, row.count])
        );

        const allOrgs = await db.select().from(organizations).orderBy(organizations.name);
        return allOrgs.map((organization) => ({
            ...organization,
            memberCount: memberCountByOrg.get(organization.id) ?? 0,
            patientCount: patientCountByOrg.get(organization.id) ?? 0,
        }));
    }

    /** Members joined with user identity, for the admin member table. */
    async listMembersWithUsers(organizationId: string): Promise<
        Array<OrganizationMember & { email: string | null; userName: string | null; userRole: string | null }>
    > {
        const rows = await db
            .select({
                member: organizationMembers,
                email: users.email,
                userName: users.name,
                userRole: users.role,
            })
            .from(organizationMembers)
            .leftJoin(users, eq(organizationMembers.userId, users.id))
            .where(eq(organizationMembers.organizationId, organizationId));
        return rows.map(({ member, email, userName, userRole }) => ({
            ...member,
            email,
            userName,
            userRole,
        }));
    }

    /** Upsert-style member add: reactivates a removed row instead of failing the unique index. */
    async upsertMember(opts: {
        organizationId: string;
        userId: string;
        role: string;
        invitedByUserId?: string | null;
    }): Promise<OrganizationMember> {
        const existing = await db
            .select()
            .from(organizationMembers)
            .where(
                and(
                    eq(organizationMembers.organizationId, opts.organizationId),
                    eq(organizationMembers.userId, opts.userId)
                )
            )
            .limit(1);
        if (existing[0]) {
            const rows = await db
                .update(organizationMembers)
                .set({ role: opts.role, status: 'active' })
                .where(eq(organizationMembers.id, existing[0].id))
                .returning();
            return rows[0];
        }
        return this.addMember(opts);
    }

    async removeMember(organizationId: string, userId: string): Promise<boolean> {
        const rows = await db
            .update(organizationMembers)
            .set({ status: 'removed' })
            .where(
                and(
                    eq(organizationMembers.organizationId, organizationId),
                    eq(organizationMembers.userId, userId)
                )
            )
            .returning();
        return rows.length > 0;
    }

    /** Active memberships joined with org branding, for /auth/me + login. */
    async listActiveOrganizationsForUser(userId: string): Promise<Organization[]> {
        try {
            const rows = await db
                .select({ organization: organizations })
                .from(organizationMembers)
                .innerJoin(organizations, eq(organizationMembers.organizationId, organizations.id))
                .where(
                    and(
                        eq(organizationMembers.userId, userId),
                        eq(organizationMembers.status, 'active'),
                        eq(organizations.isActive, true)
                    )
                );
            return rows.map((r) => r.organization);
        } catch (error) {
            logger.error('Error listing organizations for user', error, { userId });
            return [];
        }
    }

    async addMember(opts: {
        organizationId: string;
        userId: string;
        role: string;
        status?: string;
        invitedByUserId?: string | null;
    }): Promise<OrganizationMember> {
        const rows = await db
            .insert(organizationMembers)
            .values({
                organizationId: opts.organizationId,
                userId: opts.userId,
                role: opts.role,
                status: opts.status ?? 'active',
                invitedByUserId: opts.invitedByUserId ?? null,
            })
            .returning();
        logger.info('Organization member added', {
            organizationId: opts.organizationId,
            role: opts.role,
        });
        return rows[0];
    }

    async listMembers(organizationId: string): Promise<OrganizationMember[]> {
        return db
            .select()
            .from(organizationMembers)
            .where(eq(organizationMembers.organizationId, organizationId));
    }

    async countActiveMembers(organizationId: string): Promise<number> {
        const rows = await db
            .select()
            .from(organizationMembers)
            .where(
                and(
                    eq(organizationMembers.organizationId, organizationId),
                    eq(organizationMembers.status, 'active')
                )
            );
        return rows.length;
    }

    async listOrganizationsForUser(userId: string): Promise<OrganizationMember[]> {
        return db.select().from(organizationMembers).where(eq(organizationMembers.userId, userId));
    }

    /**
     * Active organization IDs for a user (org-scoping / PACE tenancy).
     * Empty array = user has no org memberships (legacy pilot staff) — callers
     * treat that as "unscoped" for backward compatibility, NOT "sees nothing".
     * Never throws: a lookup failure falls back to unscoped rather than
     * breaking every clinical read behind the middleware.
     */
    async listActiveOrgIdsForUser(userId: string): Promise<string[]> {
        try {
            const rows = await db
                .select({ organizationId: organizationMembers.organizationId })
                .from(organizationMembers)
                .where(
                    and(eq(organizationMembers.userId, userId), eq(organizationMembers.status, 'active'))
                );
            return rows.map((r) => r.organizationId);
        } catch (error) {
            logger.error('Error listing active org ids for user', error, { userId });
            return [];
        }
    }
}

export const organizationRepository = new OrganizationRepository();
