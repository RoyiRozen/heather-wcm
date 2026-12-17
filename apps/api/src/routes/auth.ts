/**
 * Authentication Routes
 * Login, register, and user management
 */

import express from 'express';
import { timingSafeEqual } from 'node:crypto';
import { normalizeEmail } from '../../../../packages/common/src/email-normalize';
import type { Request, Response } from 'express';
import path from 'path';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { createLogger } from '../../../../packages/common/src/logger';
import { userRepository } from '../../../../packages/storage/src/repositories/user-repository';
import { transcriptRepository } from '../../../../packages/storage/src/repositories/transcript-repository';
import { hashPassword, verifyPassword, generateToken } from '../../../../packages/common/src/auth';
import {
  EDGE_WHITESPACE_HINT,
  hasEdgeWhitespace,
  validateNewPassword,
} from '../../../../packages/common/src/password-policy';
import { requireAuth, requireAdmin } from '../middleware/auth';
import { authRateLimit } from '../middleware/rate-limit';
import posthog from '../lib/posthog';
import { organizationRepository } from '../../../../packages/storage/src/repositories/organization-repository';
import { isPlatformRole } from '../middleware/org-scope';
import { claimPendingInvitesForUser } from '../lib/org-invites';
import { organizationInviteRepository } from '../../../../packages/storage/src/repositories/organization-invite-repository';
import { hidePilotPrivilegedDiagnostics, hidePilotPublicAcquisition } from '../middleware/pilot-runtime';

/**
 * Org separation (doc 12): the organizations returned to the client, used for
 * dashboard branding + the admin org switcher. Platform roles (admin/dev) get
 * every active org; everyone else gets their memberships. Branding fields
 * only — never patient data.
 */
async function loadUserOrganizations(userId: string, role?: string) {
  const orgs = isPlatformRole(role)
    ? (await organizationRepository.listAllWithCounts()).filter((org) => org.isActive)
    : await organizationRepository.listActiveOrganizationsForUser(userId);
  return orgs.map((org) => ({
    id: org.id,
    slug: org.slug,
    name: org.name,
    brandName: org.brandName ?? org.name,
    logoUrl: org.logoUrl ?? null,
  }));
}

/**
 * Org onboarding: the organizations a clinician may claim for themselves at
 * signup / first login. Deliberately limited to the two pilot health systems —
 * 'other' and B2C 'individual' orgs are assigned by admins or invites, never
 * self-selected. Membership drives org-scoped patient visibility (doc 12),
 * so anything outside this allowlist must not be joinable from a public form.
 */
// Nov 6, 2026: Northwell Lenox Hill is no longer offered at sign-up (existing
// members keep their membership; admins can still add people to it).
const SELECTABLE_ORG_SLUGS = ['wcm'] as const;

/** Resolve a self-selectable org from an untrusted slug; null = not joinable. */
/**
 * Pilot department ('ed' | 'ctp'), asked of Weill Cornell staff at signup.
 *
 * WCM runs the ED study and the CTP heart-failure trial out of one dashboard,
 * and the department decides which protocols a user may enroll patients onto
 * (enforced on the patient-create and protocol-assign routes). Unlike
 * professionalRole this is a bare varchar with no DB-level enum, so this
 * validation is the ONLY thing keeping junk out of the column.
 *
 * Returns: the value to persist, or `undefined` to leave it unset, or the
 * string 'invalid' when the caller sent something unrecognized.
 */
const VALID_DEPARTMENTS = ['ed', 'ctp'] as const;

function resolveDepartmentSelection(
  department: unknown,
  orgSlug: unknown
): 'ed' | 'ctp' | undefined | 'invalid' {
  if (department === undefined || department === null || department === '') return undefined;
  if (typeof department !== 'string') return 'invalid';
  if (!(VALID_DEPARTMENTS as readonly string[]).includes(department)) return 'invalid';
  // Departments only mean anything inside the org that runs both lanes. Storing
  // one for any other org would gate that user's protocol list on a distinction
  // their organization does not make.
  if (orgSlug !== 'wcm') return undefined;
  return department as 'ed' | 'ctp';
}

/**
 * Security review 2026-11-16: accounts are invite-only. Open registration
 * created a `case_manager` (which passes every clinical-staff check) for
 * anyone, let them join WCM from the logo picker, and made any unregistered
 * ADMIN_EMAILS address an admin. Now an account needs the token from a
 * pending, unexpired invite for that email: the token only arrives in the
 * invite email, so holding it proves the address. Organization membership
 * comes only from invites (or an admin), never from the sign-up form.
 */
export const INVITE_REQUIRED_MESSAGE =
  'Sign-up is by invitation. Use the link in your MedComm invitation email, or ask your administrator to invite this email address.';
export const ORGANIZATION_BY_INVITATION_MESSAGE =
  'Organizations are assigned by invitation. Ask your MedComm administrator to add you to your organization.';
export const TECHNICAL_TEAM_ASSIGNED_MESSAGE =
  'The Technical Team role is assigned by an administrator.';

function tokensMatch(expected: string, provided: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(provided);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The pending, unexpired invite for this email whose token was supplied. */
export async function findInviteForRegistration(email: string, inviteToken: unknown) {
  if (typeof inviteToken !== 'string') return null;
  const token = inviteToken.trim();
  if (token.length === 0 || token.length > 200) return null;
  const invites = await organizationInviteRepository.findClaimableByEmail(email);
  return invites.find((invite) => tokensMatch(invite.token, token)) ?? null;
}

const logger = createLogger('auth-routes');
const router = express.Router();

// Block 14: shared canonical form (packages/common/src/email-normalize.ts) —
// the same rule the user repository applies on lookup and create.

function getAdminEmailAllowlist(): Set<string> {
  const raw = process.env.ADMIN_EMAILS || process.env.ADMIN_EMAIL_ALLOWLIST || '';
  return new Set(
    raw
      .split(',')
      .map((e) => normalizeEmail(e))
      .filter(Boolean)
  );
}

function isAllowlistedAdminEmail(email: string): boolean {
  const allowlist = getAdminEmailAllowlist();
  if (allowlist.size === 0) return false;
  return allowlist.has(normalizeEmail(email));
}

/**
 * GET /api/auth/db-status
 * Check database status and tables
 */
// Security review 2026-11-16: listed tables and DB host/user to anyone; admin only now.
router.get('/db-status', hidePilotPrivilegedDiagnostics, requireAuth, requireAdmin, async (_req: Request, res: Response) => {
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    connectionTimeoutMillis: 30000, // 30 seconds for Neon cold starts
    ssl: process.env.DATABASE_URL?.includes('neon.tech')
      ? { rejectUnauthorized: false }
      : undefined,
  });

  try {
    // Check connection
    await pool.query('SELECT 1');

    // Check if users table exists
    const tablesResult = await pool.query(`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = 'public'
      ORDER BY table_name
    `);

    const tables = tablesResult.rows.map((r) => r.table_name);
    const hasUsersTable = tables.includes('users');

    res.json({
      status: 'connected',
      databaseUrl: process.env.DATABASE_URL?.replace(/:[^:@]+@/, ':****@'),
      tables,
      hasUsersTable,
      message: hasUsersTable
        ? '✅ Users table exists'
        : '❌ Users table missing - run POST /api/auth/run-migrations',
    });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logger.error('Diag endpoint failed', error instanceof Error ? error : new Error(errorMessage));
    res.status(500).json({
      status: 'error',
      error: process.env.NODE_ENV !== 'production' ? errorMessage : 'Internal server error',
      databaseUrl:
        process.env.NODE_ENV !== 'production'
          ? process.env.DATABASE_URL?.replace(/:[^:@]+@/, ':****@')
          : undefined,
    });
  } finally {
    await pool.end();
  }
});

/**
 * GET /api/auth/db-url
 * Return full DATABASE_URL for local debugging (dev only)
 */
router.get('/db-url', hidePilotPrivilegedDiagnostics, async (_req: Request, res: Response) => {
  // Only allow in non-production to avoid leaking credentials
  if (process.env.NODE_ENV === 'production') {
    res.status(403).json({ error: 'Forbidden in production' });
    return;
  }

  res.json({ databaseUrl: process.env.DATABASE_URL || null });
});

/**
 * POST /api/auth/run-migrations
 * Manually run database migrations
 */
// Security review 2026-11-16: ran migrations for anyone; admin only now.
router.post('/run-migrations', hidePilotPrivilegedDiagnostics, requireAuth, requireAdmin, async (_req: Request, res: Response) => {
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    connectionTimeoutMillis: 30000, // 30 seconds for Neon cold starts
    ssl: process.env.DATABASE_URL?.includes('neon.tech')
      ? { rejectUnauthorized: false }
      : undefined,
  });

  const db = drizzle(pool);

  try {
    // Test connection
    await pool.query('SELECT 1');

    // Run migrations
    const migrationsPath = path.join(process.cwd(), 'packages/storage/migrations');
    await migrate(db, { migrationsFolder: migrationsPath });

    // Check tables after migration
    const tablesResult = await pool.query(`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = 'public'
      ORDER BY table_name
    `);

    const tables = tablesResult.rows.map((r) => r.table_name);

    res.json({
      status: 'success',
      message: '✅ Migrations completed successfully',
      tables,
      hasUsersTable: tables.includes('users'),
    });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logger.error('Manual migration failed', { error: errorMessage });
    res.status(500).json({
      status: 'error',
      error: process.env.NODE_ENV !== 'production' ? errorMessage : 'Migration failed',
    });
  } finally {
    await pool.end();
  }
});

/**
 * GET /api/auth/organizations
 * Public: the organizations selectable during signup/onboarding. Branding
 * fields only — never member counts or patient data.
 */
router.get('/organizations', async (_req: Request, res: Response) => {
  try {
    const orgs = await Promise.all(
      SELECTABLE_ORG_SLUGS.map((slug) => organizationRepository.findBySlug(slug))
    );
    res.json({
      organizations: orgs
        .filter((org): org is NonNullable<typeof org> => !!org && org.isActive)
        .map((org) => ({
          slug: org.slug,
          name: org.name,
          brandName: org.brandName ?? org.name,
          logoUrl: org.logoUrl ?? null,
        })),
    });
  } catch (error) {
    logger.error('Error listing selectable organizations', error);
    res.status(500).json({ error: 'Failed to load organizations' });
  }
});

/**
 * GET /api/auth/login
 * Returns 405 Method Not Allowed - login requires POST
 */
router.get('/login', (_req: Request, res: Response) => {
  res.status(405).json({
    error: 'Method Not Allowed',
    message: 'Login requires a POST request with email and password in the body',
    allowedMethods: ['POST'],
  });
});

/**
 * POST /api/auth/login
 * Login with email and password
 */
router.post('/login', authRateLimit, async (req: Request, res: Response) => {
  try {
    const { email, password } = req.body;

    logger.info('Login attempt', { email, hasPassword: !!password });

    if (!email || !password) {
      res.status(400).json({ error: 'Email and password are required' });
      return;
    }

    // Block 1.5 (CTP #3): a trailing space in the email field is never
    // intended, so trim the identifier. The password is left exactly as typed.
    const loginEmail = String(email).trim();

    // Find user
    const user = await userRepository.findByEmail(loginEmail);
    if (!user) {
      res.status(401).json({ error: 'Invalid email or password' });
      return;
    }

    // Verify password
    const isValid = await verifyPassword(password, user.passwordHash);
    if (!isValid) {
      // Aug 21: a login failed because the password field carried a trailing
      // space, and "Invalid email or password" gave no way to see that. If
      // trimming would have worked, say so — it reveals nothing an attacker
      // does not already control.
      if (
        hasEdgeWhitespace(String(password)) &&
        (await verifyPassword(String(password).trim(), user.passwordHash))
      ) {
        res.status(401).json({ error: `Invalid email or password. ${EDGE_WHITESPACE_HINT}` });
        return;
      }
      res.status(401).json({ error: 'Invalid email or password' });
      return;
    }

    // Bootstrap admin role from allowlist
    let effectiveRole = user.role || 'case_manager';
    if (isAllowlistedAdminEmail(user.email) && user.role !== 'admin') {
      await userRepository.updateRole(user.id, 'admin');
      effectiveRole = 'admin';
      logger.info('User auto-promoted to admin via allowlist', { userId: user.id, email: user.email });
    } else if (user.role === 'admin') {
      effectiveRole = 'admin';
    }

    // Update last login
    await userRepository.updateLastLogin(user.id);

    // Generate token
    const token = generateToken({
      userId: user.id,
      email: user.email,
      role: effectiveRole,
    });

    logger.info('User logged in', { userId: user.id, email: user.email });

    posthog.identify({
      distinctId: user.id,
      properties: {
        $set: { email: user.email, name: user.name, role: effectiveRole },
        $set_once: { first_login: new Date().toISOString() },
      },
    });
    posthog.capture({
      distinctId: user.id,
      event: 'user_logged_in',
      properties: { email: user.email, role: effectiveRole },
    });

    // Org invites (doc 12): claim any invites that arrived while this account
    // already existed (or after a failed claim at registration). Best-effort.
    await claimPendingInvitesForUser({ id: user.id, email: user.email });

    // Org separation (doc 12): the dashboard brands itself from the user's
    // organizations. Best-effort — a lookup failure never blocks login.
    const organizations = await loadUserOrganizations(user.id, effectiveRole).catch(() => []);

    // Check if user needs to complete profile (missing terms consent,
    // professional role, or org membership). Every non-platform user must
    // belong to an organization — an unassigned user sees nothing once
    // FEATURE_ORG_ISOLATION is on, so the gate forces the choice up front.
    const needsTermsConsent = !user.termsAccepted;
    const needsProfessionalRole = !user.professionalRole;
    const needsOrganization = !isPlatformRole(effectiveRole) && organizations.length === 0;
    // WCM runs two pilots (ED study + CTP trial) out of one dashboard, and the
    // department decides which protocols a user may enroll patients onto. A WCM
    // member who has never chosen one is asked at login.
    //
    // Deliberately scoped to WCM membership: `department` is legitimately NULL
    // for every non-pilot user in every other org, so an unconditional
    // `!user.department` would gate the entire user base behind a question that
    // means nothing to them. Platform roles are cross-department and exempt.
    const isWcmMember = organizations.some((org) => org.slug === 'wcm');
    const needsDepartment =
      !isPlatformRole(effectiveRole) && isWcmMember && !user.department;
    const requiresProfileCompletion =
      needsTermsConsent || needsProfessionalRole || needsOrganization || needsDepartment;

    res.json({
      token,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: effectiveRole,
        professionalRole: user.professionalRole || null,
        professionalRoleOther: user.professionalRoleOther,
        termsAccepted: user.termsAccepted || false,
        // ED pilot: which pilot lane this user staffs ('ctp' | 'ed' | null).
        // Drives which protocols the enrollment page offers. Serialized on
        // login as well as /me so the gate is right on first paint, not only
        // after a refresh.
        department: user.department ?? null,
        organizations,
      },
      requiresProfileCompletion,
      profileCompletionNeeds: requiresProfileCompletion ? {
        termsConsent: needsTermsConsent,
        professionalRole: needsProfessionalRole,
        organization: needsOrganization,
        department: needsDepartment,
      } : null,
    });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logger.error('Login error', {
      error: errorMessage,
      stack: error instanceof Error ? error.stack : undefined,
    });

    // Check for common database errors
    if (errorMessage.includes('relation') && errorMessage.includes('does not exist')) {
      res.status(500).json({
        error: 'Database not initialized. Please run migrations.',
        details: process.env.NODE_ENV === 'development' ? errorMessage : undefined,
      });
      return;
    }

    if (errorMessage.includes('connect') || errorMessage.includes('ECONNREFUSED')) {
      res.status(500).json({
        error: 'Database connection failed. Please check DATABASE_URL configuration.',
        details: process.env.NODE_ENV === 'development' ? errorMessage : undefined,
      });
      return;
    }

    res.status(500).json({
      error: 'Failed to login',
      details: process.env.NODE_ENV === 'development' ? errorMessage : undefined,
    });
  }
});

/**
 * POST /api/auth/register
 * Register a new user. Invite-only: needs `inviteToken` from a pending invite
 * for this email (see INVITE_REQUIRED_MESSAGE).
 */
router.post('/register', hidePilotPublicAcquisition, authRateLimit, async (req: Request, res: Response) => {
  try {
    const { email, password, name, professionalRole, professionalRoleOther, termsAccepted, visitorId, organizationSlug, department, inviteToken } = req.body;

    // Validate all required fields
    if (!email || !password || !name) {
      res.status(400).json({ error: 'Email, password, and name are required' });
      return;
    }

    // Block 1.5 (CTP #3): identifiers are trimmed (a trailing space in the
    // email field is never what the person meant); passwords are NOT trimmed
    // silently — edge whitespace is reported so they can see the real problem.
    const registerEmail = String(email).trim();

    const invite = await findInviteForRegistration(registerEmail, inviteToken);
    if (!invite) {
      logger.warn('Registration refused without a valid invite', {
        callflowEvent: 'auth.register_refused',
        hadInviteToken: typeof inviteToken === 'string' && inviteToken.trim().length > 0,
      });
      res.status(403).json({ error: INVITE_REQUIRED_MESSAGE, code: 'invite_required' });
      return;
    }

    const passwordPolicy = validateNewPassword(String(password), {
      username: registerEmail,
      extraDenyTerms: typeof organizationSlug === 'string' ? [organizationSlug] : [],
    });
    if (!passwordPolicy.ok) {
      res.status(400).json({ error: passwordPolicy.reason });
      return;
    }

    const normalizedVisitorId =
      typeof visitorId === 'string' && visitorId.trim().length > 0 && visitorId.trim().length <= 100
        ? visitorId.trim()
        : undefined;

    // Validate Terms of Use consent
    if (!termsAccepted) {
      res.status(400).json({ error: 'You must accept the Terms of Use to create an account' });
      return;
    }

    // Validate professional role if provided. Technical Team unlocks developer
    // tools (patient time travel), so it is never self-selected.
    if (professionalRole === 'technical_team') {
      res.status(400).json({ error: TECHNICAL_TEAM_ASSIGNED_MESSAGE });
      return;
    }
    const validRoles = ['physician', 'resident', 'care_manager', 'other'] as const;
    const roleToUse = professionalRole && validRoles.includes(professionalRole) ? professionalRole : 'care_manager';

    // The sign-up form's organization choice is NOT a membership grant: the
    // invite carries the organization and is claimed below. The department
    // question (WCM only) is scoped by the invite's organization too, so a
    // non-WCM invitee who leaves the WCM logo selected stores no department.
    let inviteOrgSlug: 'wcm' | undefined;
    try {
      const wcmOrganization = await organizationRepository.findBySlug('wcm');
      inviteOrgSlug = wcmOrganization && invite.organizationId === wcmOrganization.id ? 'wcm' : undefined;
    } catch {
      inviteOrgSlug = undefined;
    }
    const departmentToUse = resolveDepartmentSelection(
      department,
      organizationSlug === 'wcm' ? inviteOrgSlug : undefined
    );
    if (departmentToUse === 'invalid') {
      res.status(400).json({ error: 'Invalid department selection' });
      return;
    }

    // Check if user already exists
    const existing = await userRepository.findByEmail(registerEmail);
    if (existing) {
      res.status(400).json({ error: 'User with this email already exists' });
      return;
    }

    // Hash password
    const passwordHash = await hashPassword(password);

    // Create user with terms consent timestamp. Never admin at sign-up: the
    // ADMIN_EMAILS allowlist promotes an existing account at login only.
    const termsAcceptedAt = new Date();
    const adminRole = 'case_manager';
    const user = await userRepository.create({
      email: registerEmail,
      passwordHash,
      name,
      role: adminRole,
      professionalRole: roleToUse,
      professionalRoleOther: roleToUse === 'other' ? professionalRoleOther : null,
      termsAccepted: true,
      termsAcceptedAt,
      department: departmentToUse ?? null,
    });

    posthog.identify({
      distinctId: user.id,
      properties: {
        $set: { email: user.email, name: user.name, role: adminRole, professional_role: roleToUse },
        $set_once: { created_at: new Date().toISOString() },
      },
    });
    posthog.capture({
      distinctId: user.id,
      event: 'user_registered',
      properties: {
        email: user.email,
        role: adminRole,
        professional_role: roleToUse,
        terms_accepted: true,
        invited: true,
      },
    });

    // Log registration with terms consent for audit trail
    logger.info('User registered with Terms of Use consent', {
      userId: user.id,
      email: user.email,
      professionalRole: roleToUse,
      termsAccepted: true,
      termsAcceptedAt: termsAcceptedAt.toISOString(),
    });

    // Org invites (doc 12): the invite used here, and any other pending invite
    // for this email, become active org memberships. Best-effort: a failed
    // claim is retried at every login.
    await claimPendingInvitesForUser({ id: user.id, email: user.email });

    let linkedTranscripts = 0;
    if (normalizedVisitorId) {
      try {
        linkedTranscripts = await transcriptRepository.linkVisitorTranscriptsToUser(
          normalizedVisitorId,
          user.id
        );
      } catch (linkError) {
        // Never fail the registration because of a post-registration backfill.
        logger.error('Failed to link anonymous transcripts to new account', {
          userId: user.id,
          visitorId: normalizedVisitorId,
          error: linkError instanceof Error ? linkError.message : 'unknown',
        });
      }
    }

    res.status(201).json({
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role || adminRole,
        professionalRole: user.professionalRole || roleToUse,
        professionalRoleOther: user.professionalRoleOther,
        department: user.department ?? null,
      },
      linkedTranscripts,
    });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    logger.error('Registration error', {
      error: errorMessage,
      stack: error instanceof Error ? error.stack : undefined,
    });

    // Check for common database errors
    if (errorMessage.includes('relation') && errorMessage.includes('does not exist')) {
      res.status(500).json({
        error: 'Database not initialized. Please run migrations: npm run db:migrate',
        details: process.env.NODE_ENV !== 'production' ? errorMessage : undefined,
      });
      return;
    }

    res.status(500).json({
      error: 'Failed to register user',
      details: process.env.NODE_ENV !== 'production' ? errorMessage : undefined,
    });
  }
});

/**
 * GET /api/auth/me
 * Get current user info
 */
router.get('/me', requireAuth, async (req: Request, res: Response) => {
  try {
    const user = await userRepository.findById(req.user!.id);
    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    let effectiveRole = user.role || 'case_manager';
    if (isAllowlistedAdminEmail(user.email) && user.role !== 'admin') {
      await userRepository.updateRole(user.id, 'admin');
      effectiveRole = 'admin';
      logger.info('User auto-promoted to admin via allowlist (me)', { userId: user.id, email: user.email });
    } else if (user.role === 'admin') {
      effectiveRole = 'admin';
    }

    const organizations = await loadUserOrganizations(user.id, effectiveRole).catch(() => []);

    res.json({
      id: user.id,
      email: user.email,
      name: user.name,
      role: effectiveRole,
      professionalRole: user.professionalRole || 'care_manager',
      professionalRoleOther: user.professionalRoleOther,
      termsAccepted: user.termsAccepted || false,
      department: user.department ?? null,
      lastLogin: user.lastLogin,
      organizations,
    });
  } catch (error) {
    logger.error('Error fetching user info', error);
    res.status(500).json({ error: 'Failed to fetch user info' });
  }
});

/**
 * GET /api/auth/users
 * Get all users (admin only)
 */
router.get('/users', requireAuth, requireAdmin, async (_req: Request, res: Response) => {
  try {
    const allUsers = await userRepository.findAll();
    res.json({
      users: allUsers.map((u) => ({
        id: u.id,
        email: u.email,
        name: u.name,
        role: u.role || 'case_manager',
        professionalRole: u.professionalRole || 'care_manager',
        professionalRoleOther: u.professionalRoleOther,
        createdAt: u.createdAt,
        lastLogin: u.lastLogin,
      })),
    });
  } catch (error) {
    logger.error('Error fetching users', error);
    res.status(500).json({ error: 'Failed to fetch users' });
  }
});

/**
 * PATCH /api/auth/complete-profile
 * Complete user profile (terms consent and/or professional role)
 */
router.patch('/complete-profile', requireAuth, async (req: Request, res: Response) => {
  try {
    const userId = req.user!.id;
    const { termsAccepted, professionalRole, professionalRoleOther, organizationSlug, department } = req.body;

    // Validate at least one field is being updated
    if (
      termsAccepted === undefined &&
      professionalRole === undefined &&
      organizationSlug === undefined &&
      department === undefined
    ) {
      res.status(400).json({ error: 'At least one field (termsAccepted, professionalRole, organizationSlug, or department) is required' });
      return;
    }

    // Org onboarding (security review 2026-11-16): the org gate no longer
    // grants membership from a picker. Pending invites for this email are
    // claimed; a user who still belongs to no organization is told to ask an
    // administrator.
    if (organizationSlug !== undefined) {
      await claimPendingInvitesForUser({ id: userId, email: req.user!.email });
      const memberships = await loadUserOrganizations(userId, req.user?.role ?? undefined).catch(
        () => [] as Array<{ slug: string }>
      );
      if (memberships.length === 0) {
        res.status(403).json({ error: ORGANIZATION_BY_INVITATION_MESSAGE, code: 'organization_by_invitation' });
        return;
      }
    }

    // Validate terms consent if provided
    if (termsAccepted !== undefined && termsAccepted !== true) {
      res.status(400).json({ error: 'You must accept the Terms of Use' });
      return;
    }

    // Validate professional role if provided
    const validRoles = ['physician', 'resident', 'care_manager', 'technical_team', 'other'] as const;
    if (professionalRole !== undefined && !validRoles.includes(professionalRole)) {
      res.status(400).json({ error: 'Invalid professional role' });
      return;
    }
    // Technical Team unlocks developer tools: an admin assigns it; a user who
    // already has it may keep it.
    if (professionalRole === 'technical_team' && req.user?.professionalRole !== 'technical_team') {
      res.status(400).json({ error: TECHNICAL_TEAM_ASSIGNED_MESSAGE });
      return;
    }

    // Build update data
    const updateData: {
      termsAccepted?: boolean;
      termsAcceptedAt?: Date;
      professionalRole?: string;
      professionalRoleOther?: string | null;
      department?: string | null;
    } = {};

    if (termsAccepted) {
      updateData.termsAccepted = true;
      updateData.termsAcceptedAt = new Date();
    }

    if (professionalRole) {
      updateData.professionalRole = professionalRole;
      updateData.professionalRoleOther = professionalRole === 'other' ? professionalRoleOther : null;
    }

    // An EXISTING member's org comes from their membership, not from this
    // request — the department-only prompt shows no org picker, so
    // organizationSlug is undefined here and scoping on it alone would silently
    // discard the answer. Fall back to the org they already belong to.
    let effectiveOrgSlug = organizationSlug;
    if (department !== undefined && !effectiveOrgSlug) {
      const existingOrgs = await loadUserOrganizations(userId, req.user?.role ?? undefined).catch(
        () => [] as Array<{ slug: string }>
      );
      effectiveOrgSlug = existingOrgs.find((org) => org.slug === 'wcm')?.slug;
    }

    const departmentToUse = resolveDepartmentSelection(department, effectiveOrgSlug);
    if (departmentToUse === 'invalid') {
      res.status(400).json({ error: 'Invalid department selection' });
      return;
    }
    if (departmentToUse) {
      updateData.department = departmentToUse;
    }

    // Update user profile (organizationSlug alone means nothing to write here)
    const updatedUser = Object.keys(updateData).length > 0
      ? await userRepository.completeProfile(userId, updateData)
      : await userRepository.findById(userId);
    if (!updatedUser) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    posthog.capture({
      distinctId: userId,
      event: 'profile_completed',
      properties: {
        terms_accepted: updateData.termsAccepted ?? false,
        professional_role: updateData.professionalRole,
      },
    });

    // Log profile completion for audit
    logger.info('User profile completed', {
      userId,
      termsAccepted: updateData.termsAccepted,
      termsAcceptedAt: updateData.termsAcceptedAt?.toISOString(),
      professionalRole: updateData.professionalRole,
      department: updateData.department,
    });

    const organizations = await loadUserOrganizations(
      updatedUser.id,
      updatedUser.role ?? undefined
    ).catch(() => []);

    res.json({
      user: {
        id: updatedUser.id,
        email: updatedUser.email,
        name: updatedUser.name,
        role: updatedUser.role,
        professionalRole: updatedUser.professionalRole,
        professionalRoleOther: updatedUser.professionalRoleOther,
        termsAccepted: updatedUser.termsAccepted,
        // The client caches this response as localStorage['user'], and the
        // enrollment page reads the department from exactly that blob. Omitting
        // it here would leave a freshly-chosen department invisible — the user
        // would see the wrong protocol tiles until their next login.
        department: updatedUser.department ?? null,
        organizations,
      },
    });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    logger.error('Profile completion error', { error: errorMessage });
    res.status(500).json({ error: 'Failed to complete profile' });
  }
});

export { router as authRoutes };
