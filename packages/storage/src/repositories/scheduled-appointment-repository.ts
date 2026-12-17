/**
 * Scheduled Appointment Repository
 * Database operations for ScheduledAppointment table
 * Handles AI-detected scheduling that requires Case Manager approval
 */

import { eq, and, desc, gte, lte, or } from 'drizzle-orm';
import { db, scheduledAppointments, patients, type ScheduledAppointment, type NewScheduledAppointment, type Patient } from '../db';
import { createLogger } from '../../../common/src/logger';

const logger = createLogger('scheduled-appointment-repository');

// Type for scheduled appointment status
export type ScheduledAppointmentStatus =
    | 'pending_approval'
    | 'approved'
    | 'rejected'
    | 'confirmed'
    | 'cancelled'
    | 'completed'
    | 'no_show';

// Type for appointment source
export type AppointmentSource =
    | 'ai_detected'
    | 'cm_scheduled'
    | 'patient_requested'
    | 'protocol_generated';

// Scheduled appointment with patient data
export interface ScheduledAppointmentWithPatient extends ScheduledAppointment {
    patient?: Patient | null;
}

export class ScheduledAppointmentRepository {
    /**
     * Create a new scheduled appointment
     */
    async create(data: NewScheduledAppointment): Promise<ScheduledAppointment> {
        logger.info('Creating scheduled appointment', {
            patientId: data.patientId,
            appointmentType: data.appointmentType,
            source: data.source,
        });
        const result = await db.insert(scheduledAppointments).values(data).returning();
        return result[0];
    }

    /**
     * Get all scheduled appointments with optional filtering
     */
    async findAll(filters?: {
        status?: ScheduledAppointmentStatus;
        patientId?: string;
        source?: AppointmentSource;
        fromDate?: Date;
        toDate?: Date;
        reviewedBy?: string;
    }): Promise<ScheduledAppointment[]> {
        const conditions = [];

        if (filters?.status) {
            conditions.push(eq(scheduledAppointments.status, filters.status));
        }
        if (filters?.patientId) {
            conditions.push(eq(scheduledAppointments.patientId, filters.patientId));
        }
        if (filters?.source) {
            conditions.push(eq(scheduledAppointments.source, filters.source));
        }
        if (filters?.reviewedBy) {
            conditions.push(eq(scheduledAppointments.reviewedBy, filters.reviewedBy));
        }
        if (filters?.fromDate) {
            conditions.push(
                or(
                    gte(scheduledAppointments.suggestedDate, filters.fromDate),
                    gte(scheduledAppointments.confirmedDate, filters.fromDate)
                )
            );
        }
        if (filters?.toDate) {
            conditions.push(
                or(
                    lte(scheduledAppointments.suggestedDate, filters.toDate),
                    lte(scheduledAppointments.confirmedDate, filters.toDate)
                )
            );
        }

        let query = db.select().from(scheduledAppointments);
        if (conditions.length > 0) {
            query = query.where(and(...conditions)) as any;
        }

        return query.orderBy(desc(scheduledAppointments.createdAt)) as Promise<ScheduledAppointment[]>;
    }

    /** Appointments created after a timestamp (dashboard notification polling). */
    async findCreatedSince(since: Date, limit: number = 50): Promise<ScheduledAppointment[]> {
        return db
            .select()
            .from(scheduledAppointments)
            .where(gte(scheduledAppointments.createdAt, since))
            .orderBy(desc(scheduledAppointments.createdAt))
            .limit(limit);
    }

    /**
     * Get scheduled appointments for a patient
     */
    async findByPatientId(patientId: string): Promise<ScheduledAppointment[]> {
        return db
            .select()
            .from(scheduledAppointments)
            .where(eq(scheduledAppointments.patientId, patientId))
            .orderBy(desc(scheduledAppointments.createdAt));
    }

    /**
     * Get scheduled appointment by ID
     */
    async findById(id: string): Promise<ScheduledAppointment | undefined> {
        const result = await db
            .select()
            .from(scheduledAppointments)
            .where(eq(scheduledAppointments.id, id))
            .limit(1);
        return result[0];
    }

    /**
     * Get scheduled appointment by ID with patient data
     */
    async findByIdWithPatient(id: string): Promise<ScheduledAppointmentWithPatient | undefined> {
        const result = await db
            .select({
                scheduledAppointment: scheduledAppointments,
                patient: patients,
            })
            .from(scheduledAppointments)
            .leftJoin(patients, eq(scheduledAppointments.patientId, patients.id))
            .where(eq(scheduledAppointments.id, id))
            .limit(1);

        if (result.length === 0) return undefined;

        return {
            ...result[0].scheduledAppointment,
            patient: result[0].patient,
        };
    }

    /**
     * Find all pending approval appointments
     */
    async findPendingApproval(): Promise<ScheduledAppointmentWithPatient[]> {
        const results = await db
            .select({
                scheduledAppointment: scheduledAppointments,
                patient: patients,
            })
            .from(scheduledAppointments)
            .leftJoin(patients, eq(scheduledAppointments.patientId, patients.id))
            .where(eq(scheduledAppointments.status, 'pending_approval'))
            .orderBy(desc(scheduledAppointments.createdAt));

        return results.map(({ scheduledAppointment, patient }) => ({
            ...scheduledAppointment,
            patient,
        }));
    }

    /**
     * Find upcoming approved/confirmed appointments
     */
    /**
     * Upcoming approved/confirmed scheduled appointments for ONE patient,
     * soonest first. Used by the voice context loader
     * (FEATURE_APPOINTMENTS_CONTEXT); CM-entered home visits land here with
     * source 'cm_scheduled', so this is how Heather learns about them.
     *
     * Only rows with a confirmedDate are returned — a pending_approval request
     * with nothing but an AI-suggested date is not something to tell a patient
     * about as if it were booked.
     */
    async findUpcomingForPatient(
        patientId: string,
        days: number = 30,
        now: Date = new Date()
    ): Promise<ScheduledAppointment[]> {
        const future = new Date(now);
        future.setDate(future.getDate() + days);

        return db
            .select()
            .from(scheduledAppointments)
            .where(
                and(
                    eq(scheduledAppointments.patientId, patientId),
                    or(
                        eq(scheduledAppointments.status, 'approved'),
                        eq(scheduledAppointments.status, 'confirmed')
                    ),
                    gte(scheduledAppointments.confirmedDate, now),
                    lte(scheduledAppointments.confirmedDate, future)
                )
            )
            .orderBy(scheduledAppointments.confirmedDate);
    }

    /**
     * Approved/confirmed rows with a calendar date inside [from, to] — what the
     * appointment follow-up loop arms itself from. Takes explicit bounds (not
     * `new Date()`) so the sweep and its simulation share one clock.
     */
    async findTrackableBetween(from: Date, to: Date): Promise<ScheduledAppointment[]> {
        return db
            .select()
            .from(scheduledAppointments)
            .where(
                and(
                    or(
                        eq(scheduledAppointments.status, 'approved'),
                        eq(scheduledAppointments.status, 'confirmed')
                    ),
                    gte(scheduledAppointments.confirmedDate, from),
                    lte(scheduledAppointments.confirmedDate, to)
                )
            )
            .orderBy(scheduledAppointments.confirmedDate);
    }

    async findUpcoming(days: number = 14): Promise<ScheduledAppointmentWithPatient[]> {
        const now = new Date();
        const future = new Date(now);
        future.setDate(future.getDate() + days);

        const results = await db
            .select({
                scheduledAppointment: scheduledAppointments,
                patient: patients,
            })
            .from(scheduledAppointments)
            .leftJoin(patients, eq(scheduledAppointments.patientId, patients.id))
            .where(
                and(
                    or(
                        eq(scheduledAppointments.status, 'approved'),
                        eq(scheduledAppointments.status, 'confirmed')
                    ),
                    gte(scheduledAppointments.confirmedDate, now),
                    lte(scheduledAppointments.confirmedDate, future)
                )
            )
            .orderBy(scheduledAppointments.confirmedDate);

        return results.map(({ scheduledAppointment, patient }) => ({
            ...scheduledAppointment,
            patient,
        }));
    }

    /**
     * Approve a scheduled appointment
     */
    async approve(
        id: string,
        confirmedDate: Date,
        notes?: string,
        userId?: string
    ): Promise<ScheduledAppointment> {
        logger.info('Approving scheduled appointment', { id, userId, confirmedDate: confirmedDate.toISOString() });
        const result = await db
            .update(scheduledAppointments)
            .set({
                status: 'approved',
                confirmedDate,
                reviewedAt: new Date(),
                reviewedBy: userId,
                reviewerNotes: notes,
                updatedAt: new Date(),
            })
            .where(eq(scheduledAppointments.id, id))
            .returning();
        return result[0];
    }

    /**
     * Reject a scheduled appointment
     */
    async reject(id: string, reason: string, userId?: string): Promise<ScheduledAppointment> {
        logger.info('Rejecting scheduled appointment', { id, userId, reason });
        const result = await db
            .update(scheduledAppointments)
            .set({
                status: 'rejected',
                reviewedAt: new Date(),
                reviewedBy: userId,
                reviewerNotes: reason,
                updatedAt: new Date(),
            })
            .where(eq(scheduledAppointments.id, id))
            .returning();
        return result[0];
    }

    /**
     * Cancel a scheduled appointment
     */
    async cancel(id: string, reason: string, userId?: string): Promise<ScheduledAppointment> {
        logger.info('Cancelling scheduled appointment', { id, userId, reason });
        const result = await db
            .update(scheduledAppointments)
            .set({
                status: 'cancelled',
                reviewedAt: new Date(),
                reviewedBy: userId,
                reviewerNotes: reason,
                updatedAt: new Date(),
            })
            .where(eq(scheduledAppointments.id, id))
            .returning();
        return result[0];
    }

    /**
     * Mark appointment as completed
     */
    async markCompleted(id: string): Promise<ScheduledAppointment> {
        logger.info('Marking scheduled appointment as completed', { id });
        const result = await db
            .update(scheduledAppointments)
            .set({
                status: 'completed',
                updatedAt: new Date(),
            })
            .where(eq(scheduledAppointments.id, id))
            .returning();
        return result[0];
    }

    /**
     * Mark appointment as no-show
     */
    async markNoShow(id: string): Promise<ScheduledAppointment> {
        logger.info('Marking scheduled appointment as no-show', { id });
        const result = await db
            .update(scheduledAppointments)
            .set({
                status: 'no_show',
                updatedAt: new Date(),
            })
            .where(eq(scheduledAppointments.id, id))
            .returning();
        return result[0];
    }

    /**
     * Update a scheduled appointment
     */
    async update(id: string, data: Partial<NewScheduledAppointment>): Promise<ScheduledAppointment> {
        logger.info('Updating scheduled appointment', { id });
        const result = await db
            .update(scheduledAppointments)
            .set({
                ...data,
                updatedAt: new Date(),
            })
            .where(eq(scheduledAppointments.id, id))
            .returning();
        return result[0];
    }

    /**
     * Get scheduling statistics
     */
    async getStatistics(): Promise<{
        total: number;
        byStatus: Record<string, number>;
        byType: Record<string, number>;
        bySource: Record<string, number>;
        pendingCount: number;
        upcomingThisWeek: number;
    }> {
        const results = await db.select().from(scheduledAppointments);

        const byStatus: Record<string, number> = {};
        const byType: Record<string, number> = {};
        const bySource: Record<string, number> = {};

        const now = new Date();
        const oneWeekFromNow = new Date(now);
        oneWeekFromNow.setDate(oneWeekFromNow.getDate() + 7);

        let pendingCount = 0;
        let upcomingThisWeek = 0;

        results.forEach((appointment) => {
            // Count by status
            if (appointment.status) {
                byStatus[appointment.status] = (byStatus[appointment.status] || 0) + 1;
            }

            // Count by type
            byType[appointment.appointmentType] = (byType[appointment.appointmentType] || 0) + 1;

            // Count by source
            if (appointment.source) {
                bySource[appointment.source] = (bySource[appointment.source] || 0) + 1;
            }

            // Count pending
            if (appointment.status === 'pending_approval') {
                pendingCount++;
            }

            // Count upcoming this week
            if (
                (appointment.status === 'approved' || appointment.status === 'confirmed') &&
                appointment.confirmedDate &&
                new Date(appointment.confirmedDate) >= now &&
                new Date(appointment.confirmedDate) <= oneWeekFromNow
            ) {
                upcomingThisWeek++;
            }
        });

        return {
            total: results.length,
            byStatus,
            byType,
            bySource,
            pendingCount,
            upcomingThisWeek,
        };
    }

    /**
     * Delete a scheduled appointment (typically only used for testing)
     */
    async delete(id: string): Promise<void> {
        logger.warn('Deleting scheduled appointment', { id });
        await db.delete(scheduledAppointments).where(eq(scheduledAppointments.id, id));
    }
}

export const scheduledAppointmentRepository = new ScheduledAppointmentRepository();
