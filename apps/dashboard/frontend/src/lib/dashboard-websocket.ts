/**
 * Dashboard WebSocket Client
 * Connects to the backend dashboard WebSocket for real-time updates
 * With HTTP polling fallback when WebSocket is unavailable
 */

import { getApiBaseUrlsForFallback, getDashboardWebSocketUrl } from './runtimeTargets';

// HTTP API base URLs for fallback polling
const getApiBaseUrls = (): string[] => getApiBaseUrlsForFallback();
const getWebSocketURL = (): string => getDashboardWebSocketUrl();

export interface DashboardEvent {
    type: string;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- pre-existing public API; existing callers rely on it
    data?: any;
    timestamp: string;
}

/** The live-updates link, for honest "live / reconnecting / polling / offline" indicators. */
export type DashboardConnectionState = 'connecting' | 'live' | 'reconnecting' | 'polling' | 'offline';

export class DashboardWebSocketClient {
    private ws: WebSocket | null = null;
    private url: string;
    private reconnectTimeout: ReturnType<typeof setTimeout> | null = null;
    private reconnectAttempts = 0;
    private maxReconnectAttempts = 3; // Reduced attempts before fallback
    private reconnectDelay = 2000; // Start with 2 seconds
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- pre-existing public API; existing callers rely on it
    private listeners: Map<string, Set<(data: any) => void>> = new Map();
    private isConnecting = false;
    private connectionListeners: Set<(state: DashboardConnectionState) => void> = new Set();
    private state: DashboardConnectionState = 'offline';

    // HTTP polling fallback state
    private usePolling = false;
    private pollingInterval: ReturnType<typeof setInterval> | null = null;
    private lastPollTimestamp: string | null = null;
    private pollingFrequency = 5000; // Poll every 5 seconds

    constructor() {
        this.url = getWebSocketURL();
    }

    connect(): Promise<void> {
        // If already using polling fallback, just ensure polling is running
        if (this.usePolling) {
            this.startPolling();
            return Promise.resolve();
        }

        if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
            console.log('[DashboardWS] Already connected/connecting');
            return Promise.resolve();
        }

        if (this.isConnecting) {
            console.log('[DashboardWS] Connection already in progress');
            return Promise.resolve();
        }

        this.isConnecting = true;
        if (this.state !== 'reconnecting') this.setState('connecting');

        return new Promise((resolve, reject) => {
            console.log('[DashboardWS] Connecting to:', this.url);

            try {
                // Org isolation (doc 12): pass the auth token so the server can
                // scope pushed events to the user's organizations.
                const authToken = localStorage.getItem('authToken');
                const wsUrl = authToken
                    ? `${this.url}${this.url.includes('?') ? '&' : '?'}token=${encodeURIComponent(authToken)}`
                    : this.url;
                this.ws = new WebSocket(wsUrl);

                // Set a connection timeout
                const connectionTimeout = setTimeout(() => {
                    if (this.ws && this.ws.readyState !== WebSocket.OPEN) {
                        console.warn('[DashboardWS] WebSocket connection timeout');
                        this.ws.close();
                        this.isConnecting = false;
                        this.handleConnectionFailure();
                        reject(new Error('Connection timeout'));
                    }
                }, 5000);

                this.ws.onopen = () => {
                    clearTimeout(connectionTimeout);
                    console.log('[DashboardWS] Connected successfully via WebSocket');
                    this.isConnecting = false;
                    this.reconnectAttempts = 0;
                    this.reconnectDelay = 2000;

                    // Clear any pending reconnect timeout
                    if (this.reconnectTimeout) {
                        clearTimeout(this.reconnectTimeout);
                        this.reconnectTimeout = null;
                    }

                    // Stop polling if it was running
                    this.stopPolling();
                    this.setState('live');

                    resolve();
                };

                this.ws.onmessage = (event) => {
                    try {
                        const message: DashboardEvent = JSON.parse(event.data);
                        // Live call supervision payloads carry transcript text: never print them.
                        const quiet = typeof message.type === 'string' && message.type.startsWith('call_supervision:');
                        console.log('[DashboardWS] Received message:', message.type, quiet ? '(payload not logged)' : message);

                        this.emitToListeners(message.type, message.data);
                    } catch (error) {
                        console.error('[DashboardWS] Error parsing message:', error);
                    }
                };

                this.ws.onerror = (error) => {
                    clearTimeout(connectionTimeout);
                    console.error('[DashboardWS] WebSocket error:', error);
                    this.isConnecting = false;
                    reject(error);
                };

                this.ws.onclose = (event) => {
                    clearTimeout(connectionTimeout);
                    console.log('[DashboardWS] Connection closed:', event.code, event.reason);
                    this.isConnecting = false;
                    this.ws = null;

                    // If closed abnormally and max attempts reached, switch to polling
                    if (event.code !== 1000) {
                        if (this.reconnectAttempts >= this.maxReconnectAttempts) {
                            console.log('[DashboardWS] Max reconnection attempts reached, switching to HTTP polling');
                            this.switchToPolling();
                        } else {
                            this.scheduleReconnect();
                            this.setState('reconnecting');
                        }
                    } else if (!this.usePolling) {
                        this.setState('offline');
                    }
                };
            } catch (error) {
                console.error('[DashboardWS] Failed to create WebSocket:', error);
                this.isConnecting = false;
                this.handleConnectionFailure();
                reject(error);
            }
        });
    }

    private handleConnectionFailure() {
        if (this.reconnectAttempts >= this.maxReconnectAttempts) {
            console.log('[DashboardWS] WebSocket unavailable, switching to HTTP polling fallback');
            this.switchToPolling();
        } else {
            this.scheduleReconnect();
        }
    }

    private switchToPolling() {
        console.log('[DashboardWS] Activating HTTP polling fallback');
        this.usePolling = true;
        this.setState('polling');
        this.startPolling();
    }

    private startPolling() {
        if (this.pollingInterval) {
            return; // Already polling
        }

        console.log('[DashboardWS] Starting HTTP polling (every', this.pollingFrequency / 1000, 'seconds)');

        // Initial poll
        this.poll();

        // Set up interval
        this.pollingInterval = setInterval(() => {
            this.poll();
        }, this.pollingFrequency);
    }

    private stopPolling() {
        if (this.pollingInterval) {
            clearInterval(this.pollingInterval);
            this.pollingInterval = null;
            console.log('[DashboardWS] Stopped HTTP polling');
        }
    }

    private async poll() {
        const apiBases = getApiBaseUrls();
        const token = localStorage.getItem('authToken');
        const params = this.lastPollTimestamp
            ? `?since=${encodeURIComponent(this.lastPollTimestamp)}`
            : '';

        for (let index = 0; index < apiBases.length; index++) {
            const apiBase = apiBases[index];

            try {
                const response = await fetch(`${apiBase}/api/dashboard/notifications/poll${params}`, {
                    headers: {
                        ...(token ? { 'Authorization': `Bearer ${token}` } : {}),
                    },
                });

                if (!response.ok) {
                    console.warn(
                        '[DashboardWS] Poll request failed:',
                        response.status,
                        apiBase || '[vite-proxy]'
                    );

                    // Fall through to the next configured backend for transient local-dev failures.
                    if (index < apiBases.length - 1) {
                        continue;
                    }
                    return;
                }

                const payload = await response.json() as {
                    escalations?: unknown[];
                    scheduling?: unknown[];
                    reviews?: unknown[];
                    cadenceOrchestrator?: unknown[];
                };

                // Update timestamp for next poll
                this.lastPollTimestamp = new Date().toISOString();

                const emitToListeners = (eventType: string, data: unknown) => {
                    this.emitToListeners(eventType, data);
                };

                const escalations = Array.isArray(payload.escalations) ? payload.escalations : [];
                const scheduling = Array.isArray(payload.scheduling) ? payload.scheduling : [];
                const reviews = Array.isArray(payload.reviews) ? payload.reviews : [];
                const cadenceOrchestrator = Array.isArray(payload.cadenceOrchestrator)
                    ? payload.cadenceOrchestrator
                    : [];

                if (
                    escalations.length > 0 ||
                    scheduling.length > 0 ||
                    reviews.length > 0 ||
                    cadenceOrchestrator.length > 0
                ) {
                    console.log('[DashboardWS] Poll found dashboard events', {
                        escalations: escalations.length,
                        scheduling: scheduling.length,
                        reviews: reviews.length,
                        cadenceOrchestrator: cadenceOrchestrator.length,
                    });
                }

                for (const escalation of escalations) {
                    emitToListeners('escalation:created', escalation);
                }
                for (const appointment of scheduling) {
                    emitToListeners('scheduling:created', appointment);
                }
                for (const review of reviews) {
                    emitToListeners('review:comment_created', review);
                }
                for (const item of cadenceOrchestrator) {
                    emitToListeners('cadence:orchestrator_applied', item);
                }

                if (index > 0) {
                    console.warn('[DashboardWS] Polling fallback succeeded via secondary API base:', apiBase);
                }

                return;
            } catch (error) {
                console.error(
                    '[DashboardWS] Polling error:',
                    apiBase || '[vite-proxy]',
                    error
                );

                if (index === apiBases.length - 1) {
                    return;
                }
            }
        }
    }

    private scheduleReconnect() {
        if (this.reconnectTimeout) {
            return; // Already scheduled
        }

        this.reconnectAttempts++;
        const delay = Math.min(this.reconnectDelay * Math.pow(2, this.reconnectAttempts - 1), 30000);

        console.log(`[DashboardWS] Reconnecting in ${delay}ms (attempt ${this.reconnectAttempts}/${this.maxReconnectAttempts})`);

        this.reconnectTimeout = setTimeout(() => {
            this.reconnectTimeout = null;
            this.connect().catch(error => {
                console.error('[DashboardWS] Reconnection failed:', error);
            });
        }, delay);
    }

    private emitToListeners(eventType: string, data: unknown) {
        const event: DashboardEvent = {
            type: eventType,
            data,
            timestamp: new Date().toISOString(),
        };

        const listeners = this.listeners.get(eventType);
        if (listeners) {
            listeners.forEach(callback => callback(data));
        }

        const wildcardListeners = this.listeners.get('*');
        if (wildcardListeners) {
            wildcardListeners.forEach(callback => callback(event));
        }
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- pre-existing public API; existing callers rely on it
    on(eventType: string, callback: (data: any) => void): () => void {
        if (!this.listeners.has(eventType)) {
            this.listeners.set(eventType, new Set());
        }
        this.listeners.get(eventType)!.add(callback);

        // Return unsubscribe function
        return () => {
            const listeners = this.listeners.get(eventType);
            if (listeners) {
                listeners.delete(callback);
                if (listeners.size === 0) {
                    this.listeners.delete(eventType);
                }
            }
        };
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- pre-existing public API; existing callers rely on it
    send(data: any) {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify(data));
        } else if (this.usePolling) {
            console.warn('[DashboardWS] Cannot send message in polling mode - use API directly');
        } else {
            console.warn('[DashboardWS] Cannot send message - not connected');
        }
    }

    disconnect() {
        console.log('[DashboardWS] Disconnecting...');

        if (this.reconnectTimeout) {
            clearTimeout(this.reconnectTimeout);
            this.reconnectTimeout = null;
        }

        this.stopPolling();

        if (this.ws) {
            this.ws.close(1000, 'Client disconnect');
            this.ws = null;
        }

        this.listeners.clear();
        this.reconnectAttempts = 0;
        this.usePolling = false;
        this.lastPollTimestamp = null;
    }

    isConnected(): boolean {
        return (this.ws !== null && this.ws.readyState === WebSocket.OPEN) || this.usePolling;
    }

    isUsingPolling(): boolean {
        return this.usePolling;
    }

    /** True only while the WebSocket itself is open (polling mode delivers no live call events). */
    isSocketOpen(): boolean {
        return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
    }

    connectionState(): DashboardConnectionState {
        return this.state;
    }

    /** Listen for connection-state changes (separate from event listeners; never cleared by them). */
    onConnectionChange(callback: (state: DashboardConnectionState) => void): () => void {
        this.connectionListeners.add(callback);
        return () => {
            this.connectionListeners.delete(callback);
        };
    }

    private setState(next: DashboardConnectionState) {
        if (this.state === next) return;
        this.state = next;
        this.connectionListeners.forEach((callback) => {
            try {
                callback(next);
            } catch {
                // A listener must never break the socket client.
            }
        });
    }
}

// Export singleton instance
export const dashboardWS = new DashboardWebSocketClient();
