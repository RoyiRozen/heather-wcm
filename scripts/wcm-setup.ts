/**
 * WCM first-time setup (WCM AWS package K, Dec 10, 2026).
 *
 * Makes an empty WCM database usable after the migration step, with no patient
 * data and no shell access:
 *   1. the Weill Cornell organization (`wcm`),
 *   2. the four ED presets the WCM study uses (the definitions live in
 *      seed-protocol-presets.ts, `wcmEdStudyPresets`),
 *   3. the first admin account, from settings, and its WCM membership,
 *   4. a loud warning when the WCM ED alert list is empty.
 *
 * Safe to run again: every step looks first and only adds what is missing. It
 * never updates or deletes anything, never changes an existing account's
 * password or role, and never creates patients.
 *
 * In the image: the migration target ships this bundled as dist/wcm-setup.js.
 *   node dist/wcm-setup.js        (after node dist/packages/storage/src/migrate.js)
 * Locally:
 *   DATABASE_URL=... WCM_SETUP_ADMIN_EMAIL=... WCM_SETUP_ADMIN_PASSWORD=... npx tsx scripts/wcm-setup.ts
 *
 * Settings:
 *   DATABASE_URL               required
 *   WCM_SETUP_ADMIN_EMAIL      required: the first admin's sign-in e-mail
 *   WCM_SETUP_ADMIN_PASSWORD   secret; required only while that account does not
 *                              exist yet. Must pass the app's password rules.
 *   WCM_SETUP_ADMIN_NAME       optional display name (default "WCM Administrator")
 *
 * Why a direct account and not an invite: the wcm-pilot profile turns sign-up
 * off (`/api/auth/register` answers 404), so an invite cannot be redeemed there
 * until WCM single sign-on (package G) exists.
 */

import { validateNewPassword } from '../packages/common/src/password-policy';
import { ORGS } from './seed-organizations';
import { wcmEdStudyPresets } from './seed-protocol-presets';

export const WCM_ORG_SLUG = 'wcm';
export const DEFAULT_ADMIN_NAME = 'WCM Administrator';

type PresetDefinition = ReturnType<typeof wcmEdStudyPresets>[number];

export type WcmOrgDefinition = {
  slug: string;
  name: string;
  brandName: string;
  type: string;
  logoUrl: string | null;
};

/** Everything the setup reads or writes. The real one is `createRealSetupPorts`. */
export type WcmSetupPorts = {
  findOrganizationIdBySlug(slug: string): Promise<string | null>;
  /** Creates the organization row with its slug, brand and logo. */
  createOrganization(def: WcmOrgDefinition): Promise<string>;
  getSlugMapping(slug: string): Promise<string | null>;
  setSlugMapping(slug: string, organizationId: string): Promise<void>;
  activePresetKeys(): Promise<Set<string>>;
  createPreset(preset: PresetDefinition): Promise<void>;
  findUserByEmail(email: string): Promise<{ id: string; role: string | null } | undefined>;
  createAdminUser(input: { email: string; name: string; passwordHash: string }): Promise<string>;
  activeOrganizationIdsForUser(userId: string): Promise<string[]>;
  addAdminMembership(organizationId: string, userId: string): Promise<void>;
  edAlertListSize(organizationId: string): Promise<number>;
  hashPassword(password: string): Promise<string>;
};

export type WcmSetupResult = {
  /** What this run changed, in order. Empty on a repeat run. */
  changes: string[];
  /** What this run found already in place. */
  unchanged: string[];
  warnings: string[];
};

export class WcmSetupError extends Error {}

function wcmOrgDefinition(): WcmOrgDefinition {
  const org = ORGS.find((o) => o.slug === WCM_ORG_SLUG);
  if (!org) throw new WcmSetupError(`No organization definition for '${WCM_ORG_SLUG}' in seed-organizations.ts.`);
  return { slug: org.slug, name: org.name, brandName: org.brandName, type: org.type, logoUrl: org.logoUrl };
}

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function runWcmSetup(
  env: Record<string, string | undefined>,
  ports: WcmSetupPorts,
  presets: PresetDefinition[] = wcmEdStudyPresets()
): Promise<WcmSetupResult> {
  const changes: string[] = [];
  const unchanged: string[] = [];
  const warnings: string[] = [];

  // Check the admin settings before writing anything.
  const adminEmail = (env.WCM_SETUP_ADMIN_EMAIL ?? '').trim().toLowerCase();
  if (!adminEmail) throw new WcmSetupError('WCM_SETUP_ADMIN_EMAIL is required.');
  if (!EMAIL_SHAPE.test(adminEmail)) throw new WcmSetupError('WCM_SETUP_ADMIN_EMAIL is not an e-mail address.');
  const adminName = (env.WCM_SETUP_ADMIN_NAME ?? '').trim() || DEFAULT_ADMIN_NAME;
  const existingAdmin = await ports.findUserByEmail(adminEmail);
  const password = env.WCM_SETUP_ADMIN_PASSWORD ?? '';
  if (!existingAdmin) {
    if (!password) {
      throw new WcmSetupError('WCM_SETUP_ADMIN_PASSWORD is required: the admin account does not exist yet.');
    }
    const policy = validateNewPassword(password, { username: adminEmail });
    if (!policy.ok) throw new WcmSetupError(`WCM_SETUP_ADMIN_PASSWORD does not meet the password rules: ${policy.reason}`);
  }

  // 1. Organization.
  const orgDef = wcmOrgDefinition();
  let orgId = await ports.findOrganizationIdBySlug(orgDef.slug);
  if (orgId) {
    unchanged.push(`organization '${orgDef.slug}'`);
  } else {
    orgId = await ports.createOrganization(orgDef);
    changes.push(`created organization '${orgDef.slug}'`);
  }
  if ((await ports.getSlugMapping(orgDef.slug)) === orgId) {
    unchanged.push(`slug setting for '${orgDef.slug}'`);
  } else {
    await ports.setSlugMapping(orgDef.slug, orgId);
    changes.push(`set slug setting for '${orgDef.slug}'`);
  }

  // 2. ED study presets: create a preset only when no active one has its key.
  const activeKeys = await ports.activePresetKeys();
  for (const preset of presets) {
    const key = preset.template.presetKey;
    if (!key) throw new WcmSetupError('A WCM study preset has no presetKey.');
    if (activeKeys.has(key)) {
      unchanged.push(`preset '${key}'`);
    } else {
      await ports.createPreset(preset);
      activeKeys.add(key);
      changes.push(`created preset '${key}'`);
    }
  }

  // 3. First admin and its WCM membership. An existing account is never changed.
  let adminId: string;
  if (existingAdmin) {
    adminId = existingAdmin.id;
    unchanged.push('admin account');
    if (existingAdmin.role !== 'admin') {
      warnings.push(
        `The account for WCM_SETUP_ADMIN_EMAIL already exists with role '${existingAdmin.role ?? 'none'}'. ` +
          'Setup does not change existing accounts; it was left as it is.'
      );
    }
  } else {
    adminId = await ports.createAdminUser({
      email: adminEmail,
      name: adminName,
      passwordHash: await ports.hashPassword(password),
    });
    changes.push('created admin account');
  }
  const memberships = await ports.activeOrganizationIdsForUser(adminId);
  if (memberships.includes(orgId)) {
    unchanged.push(`admin membership in '${orgDef.slug}'`);
  } else {
    await ports.addAdminMembership(orgId, adminId);
    changes.push(`added admin membership in '${orgDef.slug}'`);
  }

  // 4. ED alert list. Never filled from here: real clinician numbers are
  // entered in the Admin console. Empty means nobody is paged.
  if ((await ports.edAlertListSize(orgId)) === 0) {
    warnings.push(
      'The WCM ED alert list is EMPTY: nobody will be paged for an ED alert. ' +
        'Fill it in the Admin console before any ED patient is enrolled.'
    );
  }

  return { changes, unchanged, warnings };
}

/** The real ports, on the app's own repositories. Loaded lazily so tests never touch a database. */
export async function createRealSetupPorts(): Promise<WcmSetupPorts> {
  const { organizationRepository } = await import('../packages/storage/src/repositories/organization-repository');
  const { systemSettingsRepository } = await import('../packages/storage/src/repositories/system-settings-repository');
  const { protocolTemplateRepository } = await import('../packages/storage/src/repositories/protocol-template-repository');
  const { userRepository } = await import('../packages/storage/src/repositories/user-repository');
  const { hashPassword } = await import('../packages/common/src/auth');

  return {
    async findOrganizationIdBySlug(slug) {
      return (await organizationRepository.findBySlug(slug))?.id ?? null;
    },
    async createOrganization(def) {
      const created = await organizationRepository.create({ type: def.type, name: def.name });
      await organizationRepository.updateOrganization(created.id, {
        slug: def.slug,
        brandName: def.brandName,
        logoUrl: def.logoUrl,
        isActive: true,
      });
      return created.id;
    },
    getSlugMapping: (slug) => systemSettingsRepository.getOrganizationIdBySlug(slug),
    setSlugMapping: (slug, id) => systemSettingsRepository.setOrganizationIdForSlug(slug, id),
    async activePresetKeys() {
      const active = await protocolTemplateRepository.findAllActive();
      return new Set(active.map((t) => t.presetKey).filter((k): k is string => Boolean(k)));
    },
    async createPreset(preset) {
      await protocolTemplateRepository.createWithTouchpoints(preset.template, preset.touchpoints);
    },
    async findUserByEmail(email) {
      const user = await userRepository.findByEmail(email);
      return user ? { id: user.id, role: user.role ?? null } : undefined;
    },
    async createAdminUser({ email, name, passwordHash }) {
      const user = await userRepository.create({
        email,
        name,
        passwordHash,
        role: 'admin',
        termsAccepted: false,
      });
      return user.id;
    },
    activeOrganizationIdsForUser: (userId) => organizationRepository.listActiveOrgIdsForUser(userId),
    async addAdminMembership(organizationId, userId) {
      await organizationRepository.upsertMember({ organizationId, userId, role: 'admin' });
    },
    async edAlertListSize(organizationId) {
      return (await systemSettingsRepository.getEdOnCallCliniciansForOrg(organizationId)).length;
    },
    hashPassword,
  };
}

/**
 * Refuses our own Neon databases (production, staging, the shared dev one). The
 * imported seed scripts load the repo's .env, which points at a shared Neon
 * host, so a local run without DATABASE_URL would otherwise write there. WCM's
 * database is Amazon RDS, never Neon.
 */
export function assertWcmSetupDatabase(databaseUrl: string | undefined): void {
  if (!databaseUrl || !databaseUrl.trim()) throw new WcmSetupError('DATABASE_URL is required.');
  if (/neon\.tech/i.test(databaseUrl)) {
    throw new WcmSetupError('DATABASE_URL points at a Neon database. This command is only for the WCM database.');
  }
}

async function main(): Promise<void> {
  assertWcmSetupDatabase(process.env.DATABASE_URL);
  const result = await runWcmSetup(process.env, await createRealSetupPorts());
  for (const line of result.changes) console.log(`wcm-setup: ${line}`);
  for (const line of result.unchanged) console.log(`wcm-setup: already in place: ${line}`);
  for (const line of result.warnings) console.warn(`wcm-setup: WARNING: ${line}`);
  console.log(
    result.changes.length === 0
      ? 'wcm-setup: OK. Nothing to change.'
      : `wcm-setup: OK. ${result.changes.length} change(s) made.`
  );
}

// Entry point for both `npx tsx scripts/wcm-setup.ts` and the bundled dist/wcm-setup.js.
if (/wcm-setup\.[cm]?[jt]s$/.test(process.argv[1] ?? '')) {
  main()
    .then(() => process.exit(0))
    .catch((error) => {
      // Only our own message for setup errors; a database error's message never carries settings values.
      console.error(`wcm-setup: FAILED. ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    });
}
