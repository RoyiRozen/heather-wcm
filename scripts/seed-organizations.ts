/**
 * Seed Organizations (doc 12 PR-A)
 *
 * Idempotently upserts the three separation orgs by slug:
 *   wcm                   Weill Cornell Medicine        (health_system)
 *   northwell-lenox-hill  Northwell Lenox Hill          (health_system)
 *   other                 Other                         (practice)
 *
 * Decision (Royi 2026-07-12): the legacy `wcm-ctp` org row (where one exists)
 * IS Weill Cornell Medicine — it gets renamed/rebranded and its slug becomes
 * `wcm`; the old `organization_slug:wcm-ctp` mapping is kept pointing at it so
 * PILOT_ORG_SLUG=wcm-ctp deployments keep working.
 *
 * Usage:
 *   npx tsx scripts/seed-organizations.ts --dry-run   (default: real run)
 */

import 'dotenv/config';
import { organizationRepository } from '../packages/storage/src/repositories/organization-repository';
import { systemSettingsRepository } from '../packages/storage/src/repositories/system-settings-repository';
import { createLogger } from '../packages/common/src/logger';

const logger = createLogger('seed-organizations');
const DRY_RUN = process.argv.includes('--dry-run');

export const ORGS: Array<{
  slug: string;
  name: string;
  brandName: string;
  type: 'health_system' | 'practice';
  logoUrl: string | null;
  /** Legacy slugs whose mapped org should be adopted instead of creating anew. */
  legacySlugs: string[];
}> = [
  {
    slug: 'wcm',
    name: 'Weill Cornell Medicine',
    brandName: 'Weill Cornell Medicine',
    type: 'health_system',
    logoUrl: '/brand/orgs/wcm.png',
    legacySlugs: ['wcm-ctp'],
  },
  {
    slug: 'northwell-lenox-hill',
    name: 'Northwell Lenox Hill',
    brandName: 'Northwell Lenox Hill',
    type: 'health_system',
    logoUrl: '/brand/orgs/northwell-lenox-hill.png',
    legacySlugs: [],
  },
  {
    slug: 'other',
    name: 'Other',
    brandName: 'Other',
    type: 'practice',
    logoUrl: null,
    legacySlugs: [],
  },
];

async function seedOrganizations() {
  logger.info(`Seeding organizations${DRY_RUN ? ' (DRY RUN)' : ''}...`);

  for (const org of ORGS) {
    // 1. Already seeded under the canonical slug?
    let existing = await organizationRepository.findBySlug(org.slug);

    // 2. Adopt a legacy-mapped org (e.g. wcm-ctp) if present.
    if (!existing) {
      for (const legacySlug of org.legacySlugs) {
        const legacyId = await systemSettingsRepository.getOrganizationIdBySlug(legacySlug);
        if (legacyId) {
          existing = await organizationRepository.getById(legacyId);
          if (existing) {
            logger.info(`Adopting legacy '${legacySlug}' org as '${org.slug}'`, {
              id: existing.id,
            });
            break;
          }
        }
      }
    }

    if (DRY_RUN) {
      logger.info(existing ? `Would update ${org.slug}` : `Would create ${org.slug}`, {
        name: org.name,
        existingId: existing?.id ?? null,
      });
      continue;
    }

    if (existing) {
      await organizationRepository.updateOrganization(existing.id, {
        slug: org.slug,
        name: org.name,
        brandName: org.brandName,
        type: org.type,
        logoUrl: org.logoUrl,
        isActive: true,
      });
      logger.info(`Updated organization ${org.slug}`, { id: existing.id });
    } else {
      const created = await organizationRepository.create({ type: org.type, name: org.name });
      await organizationRepository.updateOrganization(created.id, {
        slug: org.slug,
        brandName: org.brandName,
        logoUrl: org.logoUrl,
        isActive: true,
      });
      existing = created;
      logger.info(`Created organization ${org.slug}`, { id: created.id });
    }

    // Keep the legacy JSON slug mapping in sync (canonical + legacy aliases)
    // so getOrganizationIdBySlug and PILOT_ORG_SLUG keep resolving.
    await systemSettingsRepository.setOrganizationIdForSlug(org.slug, existing.id);
    for (const legacySlug of org.legacySlugs) {
      await systemSettingsRepository.setOrganizationIdForSlug(legacySlug, existing.id);
    }
  }

  logger.info('Organization seeding complete.');
}

// Run only when this file itself is the entry point (scripts/wcm-setup.ts
// imports ORGS and is bundled into one file, where `require.main === module`
// is true for every bundled module).
if (require.main === module && /seed-organizations\.[cm]?[jt]s$/.test(process.argv[1] ?? '')) {
  seedOrganizations()
    .then(() => {
      console.log(`✅ Organizations seeded${DRY_RUN ? ' (dry run — no writes)' : ''}`);
      process.exit(0);
    })
    .catch((error) => {
      console.error('❌ Error seeding organizations:', error);
      process.exit(1);
    });
}
