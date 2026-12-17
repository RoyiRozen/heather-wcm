/**
 * Event Registry
 * Allows the API layer to register callbacks for triage events
 * This avoids circular dependencies and dynamic imports
 */

import { createLogger } from '../../common/src/logger';

const logger = createLogger('event-registry');

export interface EscalationData {
  id: string;
  patientId: string;
  promptType: string;
  level: string;
  reason: string;
  notificationStatus?: 'pending' | 'sent' | 'failed' | 'skipped';
  [key: string]: unknown;
}

export interface ScheduledAppointmentData {
  id: string;
  patientId: string;
  appointmentType: string;
  suggestedDate?: Date | null;
  suggestedTime?: string | null;
  provider?: string | null;
  location?: string | null;
  reason?: string | null;
  patientMessage?: string | null;
  aiResponse?: string | null;
  patientConfirmed?: boolean;
  status: string;
  source: string;
  priority?: string | null;
  [key: string]: unknown;
}

type EscalationCreatedCallback = (escalation: EscalationData) => void | Promise<void>;
type SchedulingCreatedCallback = (appointment: ScheduledAppointmentData) => void | Promise<void>;

// Registered callbacks
let onEscalationCreated: EscalationCreatedCallback | null = null;
let onSchedulingCreated: SchedulingCreatedCallback | null = null;

/**
 * Register a callback for when an escalation is created
 */
export function registerEscalationCreatedHandler(callback: EscalationCreatedCallback): void {
  onEscalationCreated = callback;
  logger.info('Escalation created handler registered');
}

/**
 * Register a callback for when a scheduled appointment is created
 */
export function registerSchedulingCreatedHandler(callback: SchedulingCreatedCallback): void {
  onSchedulingCreated = callback;
  logger.info('Scheduling created handler registered');
}

/**
 * Emit an escalation created event (called by escalation-detector)
 */
export function emitEscalationCreated(escalation: EscalationData): void {
  if (!onEscalationCreated) {
    logger.debug('No escalation created handler registered, skipping event');
    return;
  }

  // Use setImmediate to avoid blocking the caller
  setImmediate(async () => {
    try {
      await onEscalationCreated!(escalation);
    } catch (error) {
      logger.warn('Escalation created handler failed', { error: (error as Error).message });
    }
  });
}

/**
 * Emit a scheduling created event (called by scheduling-detector)
 */
export function emitSchedulingCreated(appointment: ScheduledAppointmentData): void {
  if (!onSchedulingCreated) {
    logger.debug('No scheduling created handler registered, skipping event');
    return;
  }

  // Use setImmediate to avoid blocking the caller
  setImmediate(async () => {
    try {
      await onSchedulingCreated!(appointment);
    } catch (error) {
      logger.warn('Scheduling created handler failed', { error: (error as Error).message });
    }
  });
}
