/**
 * Dashboard WebSocket Server
 * Provides real-time updates to dashboard clients about escalations and events
 */

import WebSocket, { WebSocketServer } from 'ws';
import { IncomingMessage } from 'http';
import { createLogger } from '../../../../packages/common/src/logger';
import EventEmitter from 'events';
import { escalationRepository } from '../../../../packages/storage/src/repositories/escalation-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { userRepository } from '../../../../packages/storage/src/repositories/user-repository';
import { verifyToken } from '../../../../packages/common/src/auth';
import { isWsAuthRequired } from '../lib/ws-auth';
import { computeOrgScope } from '../middleware/org-scope';
import { isCareTeamOrDeveloperRole } from '../middleware/auth';
import { isFeatureEnabled } from '../lib/feature-flags';
import type { SupervisionSocketClient, SupervisionSocketGateway } from '../lib/call-supervision/socket';

const logger = createLogger('dashboard-ws');

/** Re-send recent unreviewed escalations when a client connects (covers reconnect race). */
const RECENT_ESCALATION_SYNC_WINDOW_MS = 15 * 60 * 1000;

// Global event emitter for escalation events
export const dashboardEvents = new EventEmitter();

/**
 * Security review 2026-11-16: this socket replays and streams escalations with
 * patient names and phone numbers, so it opens only for the staff the HTTP
 * API's live-call surfaces serve (isCareTeamOrDeveloperRole).
 * Clinical Studio reviewers and patient/caregiver accounts are refused.
 */
export function isDashboardSocketRole(role: string | null | undefined): boolean {
    return isCareTeamOrDeveloperRole(role);
}

type ClientScope = { organizationIds: string[] | null; userId: string; token: string };

/** The path of an upgrade URL, never its query (the query carries the token). */
function upgradePath(url: string | undefined): string {
    try {
        return new URL(url || '', 'http://localhost').pathname;
    } catch {
        return '';
    }
}

function refuseUpgrade(socket: any, status: 401 | 403): void {
    try {
        socket.write(
            `HTTP/1.1 ${status} ${status === 401 ? 'Unauthorized' : 'Forbidden'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`
        );
    } catch {
        // socket already gone
    }
    socket.destroy();
}

interface DashboardClient {
    ws: WebSocket;
    id: string;
    connectedAt: Date;
    /** Org isolation (doc 12): null = unscoped platform/legacy; [] = deny. */
    organizationIds: string[] | null;
    /**
     * Live call supervision: the verified user behind the socket's token (null
     * when token-less or invalid) and the token itself, re-verified on every
     * supervision subscribe. Never logged. Unused by every other event.
     */
    userId: string | null;
    token: string | null;
}

export class DashboardWebSocketServer {
    private wss: WebSocketServer;
    private clients: Map<string, DashboardClient> = new Map();
    /** Live call supervision subscriptions (FEATURE_LIVE_CALL_SUPERVISION); created on first use. */
    private supervisionGateway: SupervisionSocketGateway | null = null;
    private supervisionRecheck: NodeJS.Timeout | null = null;

    constructor() {
        // Use noServer mode - we'll manually handle upgrade events
        this.wss = new WebSocketServer({
            noServer: true,
        });

        logger.info('📊 Dashboard WebSocket Server initialized', {
            path: '/ws/dashboard',
        });

        this.setupHandlers();
        this.setupEventListeners();
    }

    // Handle WebSocket upgrade manually (called from server.ts upgrade event)
    handleUpgrade(request: IncomingMessage, socket: any, head: Buffer) {
        const origin = request.headers.origin;
        // The URL is never logged: its query carries the login token.
        logger.info('Dashboard WebSocket upgrade', {
            origin,
            path: upgradePath(request.url),
        });
        socket.on?.('error', (error: unknown) => {
            logger.warn('Dashboard WebSocket upgrade socket error', {
                error: error instanceof Error ? error.message : String(error),
            });
        });

        void this.authenticateUpgrade(request).then((result) => {
            if (!result.ok) {
                logger.warn('Refused dashboard WebSocket', {
                    callflowEvent: 'dashboard_ws.refused',
                    reason: result.reason,
                    origin,
                });
                refuseUpgrade(socket, result.reason === 'role_not_allowed' ? 403 : 401);
                return;
            }
            this.wss.handleUpgrade(request, socket, head, (ws) => {
                this.wss.emit('connection', ws, request, result.scope);
            });
        });
    }

    /**
     * Security review 2026-11-16: the login token (the `?token=` query param the
     * dashboard already sends) is checked BEFORE the socket opens. Anonymous or
     * invalid connections used to be accepted and, with org isolation off, saw
     * every patient event. Org isolation (doc 12) still decides which events a
     * verified client receives.
     */
    private async authenticateUpgrade(
        req: IncomingMessage
    ): Promise<
        | { ok: true; scope: ClientScope }
        | { ok: false; reason: 'missing_token' | 'invalid_token' | 'role_not_allowed' | 'error' }
    > {
        try {
            const url = new URL(req.url || '', 'http://localhost');
            const token = url.searchParams.get('token');
            if (!token) return { ok: false, reason: 'missing_token' };
            const payload = verifyToken(token);
            if (!payload) return { ok: false, reason: 'invalid_token' };
            const user = await userRepository.findById(payload.userId);
            if (!user) return { ok: false, reason: 'invalid_token' };
            if (!isDashboardSocketRole(user.role)) return { ok: false, reason: 'role_not_allowed' };
            const scope = await computeOrgScope({ id: user.id, role: user.role || 'case_manager' });
            return { ok: true, scope: { organizationIds: scope.organizationIds, userId: user.id, token } };
        } catch (error) {
            logger.error('Failed to authenticate dashboard WebSocket', error);
            return { ok: false, reason: 'error' };
        }
    }

    /** Does this client's scope admit an event about the given org? */
    private clientCanSee(client: DashboardClient, organizationId: string | null | undefined): boolean {
        if (client.organizationIds === null) return true; // unscoped
        if (!organizationId) {
            // Org-less event (system-wide / legacy patient): only unscoped
            // clients under isolation; everyone when the flag is off.
            return !isFeatureEnabled('FEATURE_ORG_ISOLATION');
        }
        return client.organizationIds.includes(organizationId);
    }

    private setupHandlers() {
        this.wss.on('connection', (ws: WebSocket, req: IncomingMessage, scope: ClientScope) => {
            const clientId = `dashboard-${Date.now()}-${Math.random().toString(36).substring(7)}`;
            const { organizationIds, userId, token } = scope;

            // Socket login (Nov 16, 2026, architecture review): this socket
            // replays recent alerts with patient names and phone numbers, so
            // an unauthenticated connection gets nothing — it is closed before
            // it is registered. The dashboard always sends its auth token;
            // WS_AUTH_REQUIRED=false restores the old open behavior.
            if (isWsAuthRequired() && !userId) {
                logger.warn('Refused unauthenticated dashboard socket', {
                    clientId,
                    remoteAddress: req.socket.remoteAddress,
                });
                ws.close(4401, 'authentication required');
                return;
            }

            logger.info('Dashboard client connected', {
                clientId,
                remoteAddress: req.socket.remoteAddress,
                scoped: organizationIds !== null,
            });

            const client: DashboardClient = {
                ws,
                id: clientId,
                connectedAt: new Date(),
                organizationIds,
                userId,
                token,
            };

            this.clients.set(clientId, client);

            // Send welcome message
            this.sendToClient(client, {
                type: 'connected',
                clientId,
                timestamp: new Date().toISOString(),
            });

            void this.syncRecentEscalationsToClient(client);

            ws.on('message', (data: WebSocket.Data) => {
                try {
                    const message = JSON.parse(data.toString());
                    this.handleClientMessage(client, message);
                } catch (error) {
                    logger.error('Error parsing client message', error, { clientId });
                }
            });

            ws.on('close', (code: number, reasonBuffer: Buffer) => {
                const reason = reasonBuffer?.length ? reasonBuffer.toString() : undefined;
                logger.info('Dashboard client disconnected', { clientId, code, reason });
                this.clients.delete(clientId);
                this.supervisionGateway?.onClientClosed(clientId);
            });

            ws.on('error', (error: Error) => {
                logger.error('Dashboard WebSocket error', error, { clientId });
                this.clients.delete(clientId);
                this.supervisionGateway?.onClientClosed(clientId);
            });

            // Send ping every 30 seconds to keep connection alive
            const pingInterval = setInterval(() => {
                if (ws.readyState === WebSocket.OPEN) {
                    ws.ping();
                } else {
                    clearInterval(pingInterval);
                }
            }, 30000);
        });

        this.wss.on('error', (error: Error) => {
            logger.error('Dashboard WebSocket server error', error);
        });
    }

    private setupEventListeners() {
        // Listen for escalation events from the voice system
        dashboardEvents.on('escalation:created', (escalationData: any) => {
            logger.info('Broadcasting escalation to dashboard clients', {
                escalationId: escalationData.id,
                clientCount: this.clients.size,
            });

            this.broadcast(
                {
                    type: 'escalation:created',
                    data: escalationData,
                    timestamp: new Date().toISOString(),
                },
                escalationData?.organizationId ?? escalationData?.patient?.organizationId ?? null
            );
        });

        // Listen for other dashboard events as needed
        dashboardEvents.on('patient:updated', (patientData: any) => {
            logger.info('Broadcasting patient update to dashboard clients', {
                patientId: patientData.id,
                clientCount: this.clients.size,
            });

            this.broadcast(
                {
                    type: 'patient:updated',
                    data: patientData,
                    timestamp: new Date().toISOString(),
                },
                patientData?.organizationId ?? null
            );
        });

        dashboardEvents.on('transcript:updated', (transcriptData: any) => {
            logger.info('Broadcasting transcript update to dashboard clients', {
                transcriptId: transcriptData.id,
                patientId: transcriptData.patientId,
                clientCount: this.clients.size,
            });

            this.broadcast(
                {
                    type: 'transcript:updated',
                    data: transcriptData,
                    timestamp: new Date().toISOString(),
                },
                transcriptData?.organizationId ?? null
            );
        });

        /**
         * ED transitions G2 — one teach-back item was scored during a LIVE
         * call. Emitted by `voice-async-tool-persistence` AFTER the row
         * persists, so the Comprehension card can update that item in place
         * rather than waiting for the call to end and refetching.
         *
         * Same org-scoping as every other patient-bound emit: the publisher
         * resolves `organizationId` and the broadcast filter does the rest.
         */
        dashboardEvents.on('teach_back:result', (teachBackData: any) => {
            logger.info('Broadcasting teach-back result to dashboard clients', {
                patientId: teachBackData?.patientId,
                itemKey: teachBackData?.itemKey,
                clientCount: this.clients.size,
            });

            this.broadcast(
                {
                    type: 'teach_back:result',
                    data: teachBackData,
                    timestamp: new Date().toISOString(),
                },
                teachBackData?.organizationId ?? null
            );
        });

        /**
         * ED transitions G4 — one line of Heather's live reasoning (what she
         * noticed, what tier, what she will do next). Published by
         * `lib/live-reasoning.ts`; the text is always the string the
         * `heather_actions` row stores, so the pane and the record agree.
         */
        dashboardEvents.on('reasoning:event', (reasoningData: any) => {
            this.broadcast(
                {
                    type: 'reasoning:event',
                    data: reasoningData,
                    timestamp: new Date().toISOString(),
                },
                reasoningData?.organizationId ?? null
            );
        });

        /**
         * Live task checklist (FEATURE_CALL_TASK_CHECKLIST) — one checklist row
         * changed on a call (started, done, waiting, failed, retrying).
         * Published by `lib/call-tasks/tracker.ts`, which resolves
         * `organizationId`; the broadcast filter does the org scoping.
         */
        dashboardEvents.on('call_task:update', (taskData: any) => {
            this.broadcast(
                {
                    type: 'call_task:update',
                    data: taskData,
                    timestamp: new Date().toISOString(),
                },
                taskData?.organizationId ?? null
            );
        });

        /**
         * Live call hints (FEATURE_LIVE_CALL_HINTS): the whole hint view for
         * one live call. Published by `lib/call-hints/tracker.ts`, which
         * resolves `organizationId`; the broadcast filter does the org scoping.
         */
        dashboardEvents.on('call_hints:update', (hintData: any) => {
            this.broadcast(
                {
                    type: 'call_hints:update',
                    data: hintData,
                    timestamp: new Date().toISOString(),
                },
                hintData?.organizationId ?? null
            );
        });

        /**
         * FEATURE_DISCHARGE_PHOTOS: a patient-sent discharge photo packet (or a
         * body photo) changed. Ids and a status only; the broadcast filter does
         * the org scoping, exactly like call_hints:update.
         */
        dashboardEvents.on('discharge_photo:update', (photoData: any) => {
            this.broadcast(
                {
                    type: 'discharge_photo:update',
                    data: {
                        patientId: photoData?.patientId ?? null,
                        organizationId: photoData?.organizationId ?? null,
                        packetId: photoData?.packetId ?? null,
                        status: photoData?.status ?? null,
                    },
                    timestamp: new Date().toISOString(),
                },
                photoData?.organizationId ?? null
            );
        });

        dashboardEvents.on('scheduling:created', (schedulingData: any) => {
            logger.info('Broadcasting scheduling request to dashboard clients', {
                appointmentId: schedulingData.id,
                patientId: schedulingData.patientId,
                clientCount: this.clients.size,
            });

            this.broadcast(
                {
                    type: 'scheduling:created',
                    data: schedulingData,
                    timestamp: new Date().toISOString(),
                },
                schedulingData?.organizationId ?? null
            );
        });

        // CC-11: reviewer left a comment on a conversation → developer ping.
        dashboardEvents.on('review:comment_created', (reviewData: any) => {
            logger.info('Broadcasting review comment to dashboard clients', {
                transcriptId: reviewData?.transcriptId,
                clientCount: this.clients.size,
            });

            this.broadcast({
                type: 'review:comment_created',
                data: reviewData,
                timestamp: new Date().toISOString(),
            });
        });

        dashboardEvents.on('cadence:orchestrator_applied', (cadenceData: any) => {
            logger.info('Broadcasting cadence orchestrator activity to dashboard clients', {
                recommendationId: cadenceData?.recommendationId,
                clientCount: this.clients.size,
            });

            this.broadcast(
                {
                    type: 'cadence:orchestrator_applied',
                    data: cadenceData,
                    timestamp: new Date().toISOString(),
                },
                cadenceData?.organizationId ?? null
            );
        });
    }

    /** The supervision gateway, created on first use (only with the flag on). */
    private getSupervisionGateway(): SupervisionSocketGateway {
        if (!this.supervisionGateway) {
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const { SupervisionSocketGateway } = require('../lib/call-supervision/socket') as typeof import('../lib/call-supervision/socket');
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const { defaultGatewayDeps } = require('../lib/call-supervision/runtime') as typeof import('../lib/call-supervision/runtime');
            const { RECHECK_INTERVAL_MS } = require('../lib/call-supervision/socket') as typeof import('../lib/call-supervision/socket');
            this.supervisionGateway = new SupervisionSocketGateway(defaultGatewayDeps());
            this.supervisionRecheck = setInterval(() => {
                void this.supervisionGateway?.recheckAll().catch(() => undefined);
            }, RECHECK_INTERVAL_MS);
            this.supervisionRecheck.unref?.();
        }
        return this.supervisionGateway;
    }

    private supervisionClient(client: DashboardClient): SupervisionSocketClient {
        return {
            id: client.id,
            userId: client.userId,
            tokenValid: () => {
                if (!client.token || !client.userId) return false;
                const payload = verifyToken(client.token);
                return Boolean(payload && payload.userId === client.userId);
            },
            isOpen: () => client.ws.readyState === WebSocket.OPEN,
            bufferedAmount: () => client.ws.bufferedAmount,
            send: (payload) => this.sendToClient(client, payload),
        };
    }

    private handleClientMessage(client: DashboardClient, message: any) {
        // Live call supervision: authenticated per-call subscriptions (flag on only;
        // with the flag off these messages fall through to the unknown-type path).
        if (
            isFeatureEnabled('FEATURE_LIVE_CALL_SUPERVISION') &&
            typeof message?.type === 'string' &&
            message.type.startsWith('call_supervision:')
        ) {
            void this.getSupervisionGateway().handleMessage(this.supervisionClient(client), message);
            return;
        }

        logger.info('Received message from dashboard client', {
            clientId: client.id,
            type: message.type,
        });

        switch (message.type) {
            case 'ping':
                this.sendToClient(client, { type: 'pong', timestamp: new Date().toISOString() });
                break;

            case 'subscribe':
                // TODO: Implement subscription filters if needed
                this.sendToClient(client, {
                    type: 'subscribed',
                    filters: message.filters || {},
                    timestamp: new Date().toISOString(),
                });
                break;

            default:
                logger.warn('Unknown message type from dashboard client', {
                    clientId: client.id,
                    type: message.type,
                });
        }
    }

    private sendToClient(client: DashboardClient, data: any) {
        if (client.ws.readyState === WebSocket.OPEN) {
            try {
                client.ws.send(JSON.stringify(data));
            } catch (error) {
                logger.error('Error sending message to client', error, { clientId: client.id });
            }
        }
    }

    private async syncRecentEscalationsToClient(client: DashboardClient) {
        try {
            const since = new Date(Date.now() - RECENT_ESCALATION_SYNC_WINDOW_MS);
            const unreviewed = await escalationRepository.findAll({
                status: 'unreviewed',
                organizationIds: client.organizationIds ?? undefined,
            });
            const recent = unreviewed.filter((e) => new Date(e.createdAt) >= since);
            if (!recent.length) {
                return;
            }

            const patientIds = [...new Set(recent.map((e) => e.patientId))];
            const patientsMap = await patientRepository.findByIds(patientIds);

            for (const escalation of recent) {
                const patient = patientsMap.get(escalation.patientId);
                this.sendToClient(client, {
                    type: 'escalation:created',
                    data: {
                        ...escalation,
                        patient: patient
                            ? {
                                id: patient.id,
                                phone: patient.phone,
                                language: patient.language,
                                firstName: patient.firstName,
                                lastName: patient.lastName,
                            }
                            : null,
                    },
                    timestamp: new Date().toISOString(),
                });
            }

            logger.info('Synced recent escalations to dashboard client on connect', {
                clientId: client.id,
                count: recent.length,
            });
        } catch (error) {
            logger.error('Failed to sync escalations to dashboard client', error, {
                clientId: client.id,
            });
        }
    }

    private broadcast(data: any, organizationId?: string | null) {
        const message = JSON.stringify(data);
        let successCount = 0;
        let errorCount = 0;

        for (const client of this.clients.values()) {
            if (!this.clientCanSee(client, organizationId ?? null)) continue;
            if (client.ws.readyState === WebSocket.OPEN) {
                try {
                    client.ws.send(message);
                    successCount++;
                } catch (error) {
                    logger.error('Error broadcasting to client', error, { clientId: client.id });
                    errorCount++;
                }
            }
        }

        logger.info('Broadcast complete', {
            totalClients: this.clients.size,
            successCount,
            errorCount,
            messageType: data.type,
        });
    }

    getConnectedClients(): number {
        return this.clients.size;
    }

    /**
     * Close every dashboard socket. The default code 1000 tells the browser the
     * link is finished (it shows "offline"). A deploy passes 1012 ("service
     * restart"), which the browser treats as a drop and reconnects, landing on
     * the new container.
     */
    close(code = 1000, reason = 'Server shutting down') {
        logger.info('Closing Dashboard WebSocket Server');

        if (this.supervisionRecheck) clearInterval(this.supervisionRecheck);
        this.supervisionGateway?.dispose();

        for (const client of this.clients.values()) {
            client.ws.close(code, reason);
        }

        this.clients.clear();
        this.wss.close();
    }
}
