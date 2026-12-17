/**
 * Realtime SSE Client for Message Streaming
 */

export interface MessageStreamEvent {
  type: 'assistant_message_sent' | 'patient_replied' | 'escalation_detected' | 'error';
  data: any;
  timestamp: string;
}

export class RealtimeClient {
  private eventSource: EventSource | null = null;
  private handlers: Map<string, (event: MessageStreamEvent) => void> = new Map();

  /**
   * Connect to message stream
   */
  connect(sessionId: string) {
    if (this.eventSource) {
      this.disconnect();
    }

    // TODO: Replace with actual SSE endpoint when implemented
    const url = `/api/messages/stream?sessionId=${sessionId}`;
    
    try {
      this.eventSource = new EventSource(url);

      this.eventSource.onmessage = (event) => {
        try {
          const data: MessageStreamEvent = JSON.parse(event.data);
          this.emit(data.type, data);
        } catch (err) {
          console.error('Failed to parse SSE message:', err);
        }
      };

      this.eventSource.onerror = (error) => {
        console.error('SSE connection error:', error);
        this.emit('error', {
          type: 'error',
          data: { message: 'Connection error' },
          timestamp: new Date().toISOString(),
        });
      };
    } catch (err) {
      console.error('Failed to create EventSource:', err);
    }
  }

  /**
   * Disconnect from stream
   */
  disconnect() {
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }
  }

  /**
   * Register event handler
   */
  on(eventType: string, handler: (event: MessageStreamEvent) => void) {
    this.handlers.set(eventType, handler);
  }

  /**
   * Remove event handler
   */
  off(eventType: string) {
    this.handlers.delete(eventType);
  }

  /**
   * Emit event to handlers
   */
  private emit(eventType: string, event: MessageStreamEvent) {
    const handler = this.handlers.get(eventType);
    if (handler) {
      handler(event);
    }
    
    // Also call generic handler
    const genericHandler = this.handlers.get('*');
    if (genericHandler) {
      genericHandler(event);
    }
  }
}

/**
 * Create a new realtime client instance
 */
export function createRealtimeClient(): RealtimeClient {
  return new RealtimeClient();
}

