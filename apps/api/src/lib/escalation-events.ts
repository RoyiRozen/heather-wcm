/**
 * Escalation Event Emitter
 * Helper module to emit escalation events to dashboard WebSocket
 * Located in API layer to avoid circular dependencies
 */

import { createLogger } from '../../../../packages/common/src/logger';
import { escalationRepository } from '../../../../packages/storage/src/repositories/escalation-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { transcriptRepository } from '../../../../packages/storage/src/repositories/transcript-repository';
import { clinicalMonitoringListener } from '../../../../packages/triage/src/clinical-monitoring-listener';
import {
    registerEscalationCreatedHandler,
    registerSchedulingCreatedHandler
} from '../../../../packages/triage/src/event-registry';
import { maybeScheduleYellowZoneRecheck } from './protocol-event-inserts';

const logger = createLogger('escalation-events');

// Will be set by server.ts when dashboard WebSocket is initialized
let dashboardEventsEmitter: any = null;

export function setDashboardEventsEmitter(emitter: any) {
    dashboardEventsEmitter = emitter;
    logger.info('Dashboard events emitter registered');

    // Register handlers with the triage event registry
    // This connects the triage package events to the dashboard WebSocket
    registerEscalationCreatedHandler((escalation) => {
        emitEscalationCreated(escalation);
        // Doc 11 PR-4 (dark behind FEATURE_PROTOCOL_EVENT_INSERTS): a
        // yellow-zone escalation deterministically books a next-day recheck
        // call. Best-effort — never blocks the dashboard event.
        void maybeScheduleYellowZoneRecheck(escalation);
    });

    registerSchedulingCreatedHandler((appointment) => {
        emitSchedulingCreated(appointment);
    });

    logger.info('Triage event handlers registered (escalation, scheduling)');
}

function derivePatientNameFromCaseContext(caseContext: unknown): { firstName?: string; lastName?: string } {
    try {
        const raw = typeof caseContext === 'string' ? caseContext : JSON.stringify(caseContext);
        if (!raw) return {};
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return {};

        const firstName = typeof parsed.firstName === 'string' ? parsed.firstName.trim() : '';
        const lastName = typeof parsed.lastName === 'string' ? parsed.lastName.trim() : '';

        if (firstName || lastName) {
            return {
                firstName: firstName || undefined,
                lastName: lastName || undefined,
            };
        }

        // Fallback: allow a single "name" field and best-effort split
        const fullName = typeof parsed.name === 'string' ? parsed.name.trim() : '';
        if (!fullName) return {};
        const parts = fullName.split(/\s+/).filter(Boolean);
        if (parts.length === 1) return { firstName: parts[0] };
        return { firstName: parts[0], lastName: parts.slice(1).join(' ') };
    } catch {
        return {};
    }
}

/**
 * Escalations this process has already put on the dashboard socket. The bridge
 * below uses it so an escalation is announced once per process.
 */
const announcedEscalationIds = new Set<string>();

const CROSS_PROCESS_BRIDGE_INTERVAL_MS = 10_000;
/** A new id is re-checked after this delay, so the writer's own emit wins the race. */
const CROSS_PROCESS_BRIDGE_SETTLE_MS = 2_000;
let crossProcessBridgeTimer: NodeJS.Timeout | null = null;

/**
 * Escalations written by ANOTHER process never reach this process's dashboard
 * socket: the inbound SMS webhook and the /api/cron/* routes run on the Vercel
 * serverless deploy, which has no socket, while dashboards connect here
 * (Railway). Without this, an SMS-raised alert stayed off the patient profile
 * until some unrelated escalation:created made the page refetch.
 *
 * Every 10 s, diff the unreviewed escalation ids against the ones this process
 * already announced and emit the rest through the normal path. Keyed on ids,
 * not created_at, because time-travel test rows carry a simulated created_at.
 * Ids unreviewed at startup are only marked seen, never replayed (a client gets
 * those from the on-connect sync). Read-only and best-effort.
 */
export async function startCrossProcessEscalationBridge(): Promise<void> {
    if (crossProcessBridgeTimer) return;
    let seeded = false;
    const seed = async () => {
        for (const id of await escalationRepository.findUnreviewedIds()) {
            announcedEscalationIds.add(id);
        }
        seeded = true;
    };
    await seed().catch((error) => {
        logger.error('Cross-process escalation bridge failed to seed; retrying on the next tick', error);
    });

    let running = false;
    const tick = async () => {
        if (running || !dashboardEventsEmitter) return;
        running = true;
        try {
            // Never replay the existing backlog as new: seed first if startup could not.
            if (!seeded) {
                await seed();
                return;
            }
            const knownBeforeQuery = [...announcedEscalationIds];
            const unreviewed = await escalationRepository.findUnreviewedIds();
            const fresh = unreviewed.filter((id) => !announcedEscalationIds.has(id));
            // Forget ids that are no longer unreviewed so the set stays bounded
            // (only ids known before the query: one emitted meanwhile is kept).
            const stillOpen = new Set(unreviewed);
            for (const id of knownBeforeQuery) {
                if (!stillOpen.has(id)) announcedEscalationIds.delete(id);
            }
            if (fresh.length === 0) return;
            await new Promise((resolve) => setTimeout(resolve, CROSS_PROCESS_BRIDGE_SETTLE_MS));
            for (const id of fresh) {
                if (announcedEscalationIds.has(id)) continue; // this process emitted it meanwhile
                const escalation = await escalationRepository.findById(id);
                if (!escalation) continue;
                logger.info('Bridging escalation written by another process to the dashboard', {
                    callflowEvent: 'dashboard.escalation.bridged',
                    escalationId: id,
                    patientId: escalation.patientId,
                });
                await emitEscalationCreated(escalation);
            }
        } catch (error) {
            logger.error('Cross-process escalation bridge tick failed', error);
        } finally {
            running = false;
        }
    };

    crossProcessBridgeTimer = setInterval(() => void tick(), CROSS_PROCESS_BRIDGE_INTERVAL_MS);
    crossProcessBridgeTimer.unref();
    logger.info('Cross-process escalation bridge started', {
        intervalMs: CROSS_PROCESS_BRIDGE_INTERVAL_MS,
        seeded: announcedEscalationIds.size,
    });
}

export async function emitEscalationCreated(escalation: any) {
    if (escalation?.id) announcedEscalationIds.add(String(escalation.id));
    if (!dashboardEventsEmitter) {
        logger.warn('Dashboard events emitter not initialized, skipping event emission', {
            callflowEvent: 'dashboard.escalation.emit_skipped',
            escalationId: escalation?.id,
            patientId: escalation?.patientId,
        });
        return;
    }

    try {
        // Fetch patient data to enrich the event
        const patient = await patientRepository.findById(escalation.patientId);
        const derived = patient ? derivePatientNameFromCaseContext(patient.caseContext) : {};
        const firstName = (patient?.firstName && String(patient.firstName).trim()) || derived.firstName;
        const lastName = (patient?.lastName && String(patient.lastName).trim()) || derived.lastName;

        const enrichedEscalation = {
            ...escalation,
            // Org isolation (doc 12): the WS layer filters per-connection on this.
            organizationId: patient?.organizationId ?? null,
            patient: patient ? {
                id: patient.id,
                phone: patient.phone,
                language: patient.language,
                firstName: firstName || null,
                lastName: lastName || null,
                mrn: patient.mrn,
                diseasePhase: patient.diseasePhase,
                caseContext: patient.caseContext,
                organizationId: patient.organizationId ?? null,
            } : null,
        };

        dashboardEventsEmitter.emit('escalation:created', enrichedEscalation);

        logger.info('Emitted escalation:created event to dashboard', {
            callflowEvent: 'dashboard.escalation.emitted',
            escalationId: escalation.id,
            patientId: escalation.patientId,
        });
    } catch (error) {
        logger.error('Failed to emit escalation event', error);
        // Don't fail if event emission fails
    }
}

export async function emitTranscriptUpdated(transcriptId: string) {
    try {
        const transcript = await transcriptRepository.findById(transcriptId);
        if (!transcript) {
            logger.warn('Transcript not found for emission', { transcriptId });
            return;
        }

        if (!transcript.patientId) {
            logger.info('Skipping patient-bound transcript emission for transcript without patient', {
                transcriptId,
            });
            return;
        }

        if (!dashboardEventsEmitter) {
            logger.warn('Dashboard events emitter not initialized, skipping transcript emission');
            return;
        }

        const patient = await patientRepository.findById(transcript.patientId);
        const derived = patient ? derivePatientNameFromCaseContext(patient.caseContext) : {};
        const firstName = (patient?.firstName && String(patient.firstName).trim()) || derived.firstName;
        const lastName = (patient?.lastName && String(patient.lastName).trim()) || derived.lastName;
        const payload = {
            ...transcript,
            clinicalMonitoring: clinicalMonitoringListener.evaluateMessages(
                Array.isArray(transcript.messages)
                    ? transcript.messages
                        .filter(
                            (message): message is { role: 'user' | 'assistant' | 'system'; content: string } =>
                                Boolean(
                                    message &&
                                    typeof message === 'object' &&
                                    typeof (message as { role?: unknown }).role === 'string' &&
                                    typeof (message as { content?: unknown }).content === 'string'
                                )
                        )
                        .filter((message) => message.role !== 'system')
                        .map((message) => ({
                            role: message.role,
                            content: message.content,
                        }))
                    : []
            ),
            patient: patient
                ? {
                    id: patient.id,
                    phone: patient.phone,
                    language: patient.language,
                    firstName: firstName || null,
                    lastName: lastName || null,
                    mrn: patient.mrn,
                    diseasePhase: patient.diseasePhase,
                    caseContext: patient.caseContext,
                }
                : null,
        };

        dashboardEventsEmitter.emit('transcript:updated', payload);

        logger.info('Emitted transcript:updated event to dashboard', {
            transcriptId,
            patientId: transcript.patientId,
        });
    } catch (error) {
        logger.error('Failed to emit transcript event', error);
    }
}

export async function emitSchedulingCreated(scheduledAppointment: any) {
    if (!dashboardEventsEmitter) {
        logger.warn('Dashboard events emitter not initialized, skipping scheduling event emission');
        return;
    }

    try {
        // Fetch patient data to enrich the event
        const patient = await patientRepository.findById(scheduledAppointment.patientId);
        const derived = patient ? derivePatientNameFromCaseContext(patient.caseContext) : {};
        const firstName = (patient?.firstName && String(patient.firstName).trim()) || derived.firstName;
        const lastName = (patient?.lastName && String(patient.lastName).trim()) || derived.lastName;

        const enrichedAppointment = {
            ...scheduledAppointment,
            patient: patient ? {
                id: patient.id,
                phone: patient.phone,
                language: patient.language,
                firstName: firstName || null,
                lastName: lastName || null,
                mrn: patient.mrn,
                diseasePhase: patient.diseasePhase,
                caseContext: patient.caseContext,
            } : null,
        };

        dashboardEventsEmitter.emit('scheduling:created', enrichedAppointment);

        logger.info('Emitted scheduling:created event to dashboard', {
            appointmentId: scheduledAppointment.id,
            patientId: scheduledAppointment.patientId,
            appointmentType: scheduledAppointment.appointmentType,
        });
    } catch (error) {
        logger.error('Failed to emit scheduling event', error);
        // Don't fail if event emission fails
    }
}
