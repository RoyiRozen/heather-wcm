/**
 * Phone Number Change Repository
 * Database operations for Phone Number Changes audit trail
 */

import { eq, desc } from 'drizzle-orm';
import { db, phoneNumberChanges, type PhoneNumberChange, type NewPhoneNumberChange } from '../db';
import { createLogger } from '../../../common/src/logger';

const logger = createLogger('phone-change-repository');

export class PhoneChangeRepository {
  /**
   * Create a phone number change record (audit trail)
   */
  async create(data: NewPhoneNumberChange): Promise<PhoneNumberChange> {
    logger.info('Creating phone change record', {
      patientId: data.patientId,
      oldPhone: data.oldPhone,
      newPhone: data.newPhone,
      changedBy: data.changedBy,
    });

    const result = await db.insert(phoneNumberChanges).values(data).returning();
    return result[0];
  }

  /**
   * Get all phone change history for a patient
   */
  async findByPatientId(patientId: string): Promise<PhoneNumberChange[]> {
    return db
      .select()
      .from(phoneNumberChanges)
      .where(eq(phoneNumberChanges.patientId, patientId))
      .orderBy(desc(phoneNumberChanges.changedAt));
  }

  /**
   * Get most recent phone change for a patient
   */
  async findLatestByPatientId(patientId: string): Promise<PhoneNumberChange | undefined> {
    const result = await db
      .select()
      .from(phoneNumberChanges)
      .where(eq(phoneNumberChanges.patientId, patientId))
      .orderBy(desc(phoneNumberChanges.changedAt))
      .limit(1);

    return result[0];
  }

  /**
   * Get phone change by ID
   */
  async findById(id: string): Promise<PhoneNumberChange | undefined> {
    const result = await db
      .select()
      .from(phoneNumberChanges)
      .where(eq(phoneNumberChanges.id, id))
      .limit(1);

    return result[0];
  }

  /**
   * Get all phone changes (for admin/audit purposes)
   */
  async findAll(limit: number = 100): Promise<PhoneNumberChange[]> {
    return db
      .select()
      .from(phoneNumberChanges)
      .orderBy(desc(phoneNumberChanges.changedAt))
      .limit(limit);
  }
}

export const phoneChangeRepository = new PhoneChangeRepository();

