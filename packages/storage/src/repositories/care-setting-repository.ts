/**
 * Care Setting Repository (site care map, migration 0078)
 *
 * CRUD for the destinations an organization can route an escalation to within
 * its severity band. Two invariants live HERE (the single write path) rather
 * than in the API layer, so a script or a future caller can't bypass them:
 *
 *   - `er_911` can never be deactivated or deleted. Every org always has an
 *     emergency destination; RED-zone escalations map to it unconditionally.
 *   - Only one row per (organization, setting_type). The care map is a small
 *     fixed menu, not a free-form list.
 */

import { and, asc, eq } from 'drizzle-orm';
import {
  db,
  careSettings,
  type CareSetting,
  type CareSettingType,
  type NewCareSetting,
} from '../db';
import { createLogger } from '../../../common/src/logger';

const logger = createLogger('care-setting-repository');

export const CARE_SETTING_TYPES: readonly CareSettingType[] = [
  'pcp_same_day',
  'house_visit',
  'clinic',
  'snf_eval',
  'ed',
  'er_911',
] as const;

/** Destinations that count as "outpatient" for the resolved-outpatient metric. */
export const OUTPATIENT_CARE_SETTING_TYPES: readonly CareSettingType[] = [
  'pcp_same_day',
  'house_visit',
  'clinic',
] as const;

export class CareSettingGuardError extends Error {
  readonly code = 'CARE_SETTING_GUARD';
  constructor(message: string) {
    super(message);
    this.name = 'CareSettingGuardError';
  }
}

export interface CareSettingUpdate {
  label?: string | null;
  contactName?: string | null;
  contactChannel?: CareSetting['contactChannel'];
  contactValue?: string | null;
  availabilityHours?: Record<string, unknown>;
  criteriaNotes?: string | null;
  isActive?: boolean;
  sortOrder?: number;
}

export class CareSettingRepository {
  async create(data: NewCareSetting): Promise<CareSetting> {
    if (data.settingType === 'er_911' && data.isActive === false) {
      throw new CareSettingGuardError('er_911 must remain active');
    }
    logger.info('Creating care setting', {
      organizationId: data.organizationId,
      settingType: data.settingType,
    });
    const [row] = await db.insert(careSettings).values(data).returning();
    return row;
  }

  /**
   * Insert-or-update by (organization, setting_type). Used by the seed helper
   * and the admin UI, which edits the fixed menu in place.
   */
  async upsertByType(
    organizationId: string,
    settingType: CareSettingType,
    data: CareSettingUpdate
  ): Promise<CareSetting> {
    const existing = await this.findByOrganizationAndType(organizationId, settingType);
    if (existing) return this.update(existing.id, data);
    return this.create({
      organizationId,
      settingType,
      label: data.label ?? null,
      contactName: data.contactName ?? null,
      contactChannel: data.contactChannel ?? null,
      contactValue: data.contactValue ?? null,
      availabilityHours: data.availabilityHours ?? {},
      criteriaNotes: data.criteriaNotes ?? null,
      isActive: data.isActive ?? true,
      sortOrder: data.sortOrder ?? CARE_SETTING_TYPES.indexOf(settingType),
    });
  }

  async findById(id: string): Promise<CareSetting | undefined> {
    const [row] = await db.select().from(careSettings).where(eq(careSettings.id, id)).limit(1);
    return row;
  }

  async findByOrganizationAndType(
    organizationId: string,
    settingType: CareSettingType
  ): Promise<CareSetting | undefined> {
    const [row] = await db
      .select()
      .from(careSettings)
      .where(
        and(eq(careSettings.organizationId, organizationId), eq(careSettings.settingType, settingType))
      )
      .limit(1);
    return row;
  }

  async listByOrganization(
    organizationId: string,
    opts?: { activeOnly?: boolean }
  ): Promise<CareSetting[]> {
    const conditions = [eq(careSettings.organizationId, organizationId)];
    if (opts?.activeOnly) conditions.push(eq(careSettings.isActive, true));
    return db
      .select()
      .from(careSettings)
      .where(and(...conditions))
      .orderBy(asc(careSettings.sortOrder), asc(careSettings.settingType));
  }

  async update(id: string, data: CareSettingUpdate): Promise<CareSetting> {
    const existing = await this.findById(id);
    if (!existing) throw new Error('Care setting not found');
    if (existing.settingType === 'er_911' && data.isActive === false) {
      throw new CareSettingGuardError('er_911 cannot be deactivated');
    }
    const [row] = await db
      .update(careSettings)
      .set({ ...data, updatedAt: new Date() })
      .where(eq(careSettings.id, id))
      .returning();
    return row;
  }

  async setActive(id: string, isActive: boolean): Promise<CareSetting> {
    return this.update(id, { isActive });
  }

  async delete(id: string): Promise<void> {
    const existing = await this.findById(id);
    if (!existing) return;
    if (existing.settingType === 'er_911') {
      throw new CareSettingGuardError('er_911 cannot be deleted');
    }
    await db.delete(careSettings).where(eq(careSettings.id, id));
  }
}

export const careSettingRepository = new CareSettingRepository();
