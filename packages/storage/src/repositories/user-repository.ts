/**
 * User Repository
 * Handles user authentication and management
 */

import { eq, sql } from 'drizzle-orm';
import { normalizeEmail } from '../../../common/src/email-normalize';
import { db, users, type User, type NewUser } from '../db';
import { createLogger } from '../../../common/src/logger';

const logger = createLogger('user-repository');

export class UserRepository {
  /**
   * Create a new user
   */
  async create(data: NewUser): Promise<User> {
    // Block 14: store the canonical form so lookups never depend on how the
    // user happened to type it at sign-up.
    const email = normalizeEmail(data.email);
    logger.info('Creating user', { email });
    const [user] = await db.insert(users).values({ ...data, email }).returning();
    return user;
  }

  /**
   * Find user by email
   */
  async findByEmail(email: string): Promise<User | undefined> {
    // Block 14: case-insensitive + trimmed. Compared with lower() on the column
    // so pre-existing rows stored in mixed case still match. Password checks
    // stay case-sensitive — this only affects WHO we look up, never HOW we
    // verify them.
    const normalized = normalizeEmail(email);
    if (!normalized) return undefined;
    const result = await db
      .select()
      .from(users)
      .where(sql`lower(${users.email}) = ${normalized}`)
      .orderBy(users.createdAt)
      .limit(2);
    if (result.length > 1) {
      // Two case-variant rows predate normalization. Deterministic (oldest)
      // and loud, so it gets cleaned up rather than silently flip-flopping.
      logger.warn('Multiple users match e-mail case-insensitively; using the oldest', {
        email: normalized,
        count: result.length,
      });
    }
    return result[0];
  }

  /**
   * Find user by ID
   */
  async findById(id: string): Promise<User | undefined> {
    const result = await db.select().from(users).where(eq(users.id, id)).limit(1);
    return result[0];
  }

  /**
   * Update user's last login timestamp
   */
  async updateLastLogin(id: string): Promise<void> {
    await db.update(users).set({ lastLogin: new Date() }).where(eq(users.id, id));
  }

  /**
   * Get all users (admin only)
   */
  async findAll(): Promise<User[]> {
    return db.select().from(users).orderBy(users.createdAt);
  }

  /**
   * Update user's role (admin only)
   */
  /** Clinical Studio (0091): the reviewer's own phone for one-tap test calls. */
  async updateReviewerPhone(id: string, reviewerPhone: string | null): Promise<void> {
    await db.update(users).set({ reviewerPhone }).where(eq(users.id, id));
  }

  async updateRole(id: string, role: string): Promise<void> {
    await db.update(users).set({ role }).where(eq(users.id, id));
    logger.info('User role updated', { userId: id, role });
  }

  /**
   * Complete user profile (terms consent and/or professional role)
   */
  async completeProfile(id: string, data: {
    termsAccepted?: boolean;
    termsAcceptedAt?: Date;
    professionalRole?: string;
    professionalRoleOther?: string | null;
    /** ED pilot lane ('ed' | 'ctp'); validated by the route, not here. */
    department?: string | null;
  }): Promise<User | undefined> {
    const updateData: Record<string, unknown> = {};

    if (data.termsAccepted !== undefined) {
      updateData.termsAccepted = data.termsAccepted;
      updateData.termsAcceptedAt = data.termsAcceptedAt || new Date();
    }

    if (data.professionalRole !== undefined) {
      updateData.professionalRole = data.professionalRole;
      updateData.professionalRoleOther = data.professionalRoleOther || null;
    }

    if (data.department !== undefined) {
      updateData.department = data.department;
    }

    if (Object.keys(updateData).length === 0) {
      return this.findById(id);
    }

    await db.update(users).set(updateData).where(eq(users.id, id));
    logger.info('User profile completed', { userId: id, updates: Object.keys(updateData) });

    return this.findById(id);
  }
}

export const userRepository = new UserRepository();

