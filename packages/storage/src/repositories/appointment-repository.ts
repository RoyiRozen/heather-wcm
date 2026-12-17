import { eq, desc, and, gte, lte, inArray } from 'drizzle-orm';
import { db } from '../db';
import { appointments, NewAppointment, Appointment } from '../schema';

export const appointmentRepository = {
  async create(appointment: NewAppointment): Promise<Appointment> {
    const [newAppointment] = await db.insert(appointments).values(appointment).returning();
    return newAppointment;
  },

  async findById(id: string): Promise<Appointment | undefined> {
    const results = await db.select().from(appointments).where(eq(appointments.id, id));
    return results[0];
  },

  async findByPatientId(patientId: string): Promise<Appointment[]> {
    return db
      .select()
      .from(appointments)
      .where(eq(appointments.patientId, patientId))
      .orderBy(desc(appointments.appointmentDate));
  },

  /**
   * Upcoming appointments for ONE patient, soonest first. Used by the voice
   * context loader (FEATURE_APPOINTMENTS_CONTEXT) so Heather can reference a
   * real appointment instead of asking generically. `days` bounds the horizon
   * so a distant annual visit doesn't crowd out this week's follow-up.
   */
  async findUpcomingForPatient(
    patientId: string,
    days: number = 30,
    now: Date = new Date()
  ): Promise<Appointment[]> {
    const future = new Date(now);
    future.setDate(future.getDate() + days);

    return db
      .select()
      .from(appointments)
      .where(
        and(
          eq(appointments.patientId, patientId),
          gte(appointments.appointmentDate, now),
          lte(appointments.appointmentDate, future)
        )
      )
      .orderBy(appointments.appointmentDate);
  },

  /** Scheduled/confirmed clinic appointments inside [from, to] (appointment follow-up loop). */
  async findTrackableBetween(from: Date, to: Date): Promise<Appointment[]> {
    return db
      .select()
      .from(appointments)
      .where(
        and(
          inArray(appointments.status, ['scheduled', 'confirmed']),
          gte(appointments.appointmentDate, from),
          lte(appointments.appointmentDate, to)
        )
      )
      .orderBy(appointments.appointmentDate);
  },

  async findUpcoming(days: number = 7): Promise<Appointment[]> {
    const now = new Date();
    const future = new Date(now);
    future.setDate(future.getDate() + days);

    return db
      .select()
      .from(appointments)
      .where(
        and(
          gte(appointments.appointmentDate, now),
          lte(appointments.appointmentDate, future)
        )
      )
      .orderBy(appointments.appointmentDate);
  },

  async findPendingConfirmation(withinHours: number = 24): Promise<Appointment[]> {
    const now = new Date();
    const future = new Date(now);
    future.setHours(future.getHours() + withinHours);

    return db
      .select()
      .from(appointments)
      .where(
        and(
          gte(appointments.appointmentDate, now),
          lte(appointments.appointmentDate, future),
          eq(appointments.confirmationStatus, 'pending')
        )
      )
      .orderBy(appointments.appointmentDate);
  },

  async findScheduledForDate(date: Date): Promise<Appointment[]> {
    const startOfDay = new Date(date);
    startOfDay.setHours(0, 0, 0, 0);
    
    const endOfDay = new Date(date);
    endOfDay.setHours(23, 59, 59, 999);

    return db
      .select()
      .from(appointments)
      .where(
        and(
          gte(appointments.appointmentDate, startOfDay),
          lte(appointments.appointmentDate, endOfDay),
          eq(appointments.status, 'scheduled')
        )
      );
  },

  async findCompletedOnDate(date: Date): Promise<Appointment[]> {
    const startOfDay = new Date(date);
    startOfDay.setHours(0, 0, 0, 0);
    
    const endOfDay = new Date(date);
    endOfDay.setHours(23, 59, 59, 999);

    return db
      .select()
      .from(appointments)
      .where(
        and(
          gte(appointments.appointmentDate, startOfDay),
          lte(appointments.appointmentDate, endOfDay),
          eq(appointments.status, 'completed')
        )
      );
  },

  async updateStatus(id: string, status: Appointment['status']): Promise<Appointment | undefined> {
    const [updated] = await db
      .update(appointments)
      .set({ status })
      .where(eq(appointments.id, id))
      .returning();
    return updated;
  },

  async updateConfirmationStatus(id: string, confirmationStatus: string): Promise<Appointment | undefined> {
    const [updated] = await db
      .update(appointments)
      .set({ confirmationStatus })
      .where(eq(appointments.id, id))
      .returning();
    return updated;
  }
};

