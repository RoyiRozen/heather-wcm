/**
 * MessageStreamView Component
 * Real-time display of AI agent conversation
 */

import { useState, useEffect, useRef } from 'react';
import { createRealtimeClient, type MessageStreamEvent } from '../lib/realtime';
import { useI18n } from '../lib/i18n';
import { MessagesSquare, X } from 'lucide-react';

interface MessageStreamViewProps {
  sessionId: string;
  patientId: string;
  onClose: () => void;
}

interface StreamMessage {
  id: string;
  role: 'assistant' | 'patient';
  content: string;
  timestamp: string;
}

export default function MessageStreamView({ sessionId, patientId, onClose }: MessageStreamViewProps) {
  const { t } = useI18n();
  const [messages, setMessages] = useState<StreamMessage[]>([]);
  const [isConnected, setIsConnected] = useState(false);
  const clientRef = useRef(createRealtimeClient());
  const messagesEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const client = clientRef.current;

    // Set up event handlers
    client.on('*', (event: MessageStreamEvent) => {
      console.log('Stream event:', event);
      
      if (event.type === 'assistant_message_sent') {
        setMessages(prev => [...prev, {
          id: `${Date.now()}-assistant`,
          role: 'assistant',
          content: event.data.message,
          timestamp: event.timestamp,
        }]);
      } else if (event.type === 'patient_replied') {
        setMessages(prev => [...prev, {
          id: `${Date.now()}-patient`,
          role: 'patient',
          content: event.data.message,
          timestamp: event.timestamp,
        }]);
      }
    });

    // Connect to stream
    client.connect(sessionId);
    setIsConnected(true);

    // Cleanup
    return () => {
      client.disconnect();
      setIsConnected(false);
    };
  }, [sessionId]);

  // Auto-scroll to bottom
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  const handleViewFullLog = () => {
    window.location.href = `/patient/${patientId}?tab=logs`;
  };

  return (
    <div className="overflow-hidden rounded-[18px] border border-gray-200 bg-white shadow-[0_1px_2px_rgba(17,24,39,0.04),0_2px_8px_-2px_rgba(17,24,39,0.06)]">
      {/* Header */}
      <div className="border-b border-gray-200 px-6 py-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-3">
            <h3 className="text-[17px] font-semibold text-[var(--fg)]">Live Conversation</h3>
            {isConnected && (
              <span className="inline-flex items-center rounded-full bg-green-100 px-3 py-1 text-xs font-semibold text-green-700">
                <span className="mr-2 h-2 w-2 animate-pulse rounded-full bg-green-600"></span>
                {t('message.agentActive')}
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={handleViewFullLog}
              className="rounded-lg px-2 py-1.5 text-sm font-semibold text-blue-700 transition-colors hover:bg-blue-50"
            >
              {t('message.viewFullLog')}
            </button>
            <button
              onClick={onClose}
              aria-label="Close live conversation"
              className="flex h-10 w-10 items-center justify-center rounded-xl text-gray-600 transition-colors hover:bg-gray-100 hover:text-gray-900"
            >
              <X className="h-5 w-5" aria-hidden />
            </button>
          </div>
        </div>
      </div>

      {/* Messages — same bubbles as the review screens: patient = pale Sky,
          right; Heather = white card with a hairline, left. */}
      <div className="max-h-[500px] overflow-y-auto p-6">
        {messages.length === 0 ? (
          <div className="flex flex-col items-center gap-2 py-10 text-center">
            <span className="flex h-11 w-11 items-center justify-center rounded-2xl bg-blue-50 text-blue-600">
              <MessagesSquare className="h-5 w-5" aria-hidden />
            </span>
            <p className="text-sm text-gray-600">Waiting for conversation to start...</p>
          </div>
        ) : (
          <div className="space-y-3">
            {messages.map((msg) => {
              const isHeather = msg.role === 'assistant';
              return (
                <div key={msg.id} className={`flex ${isHeather ? 'justify-start' : 'justify-end'}`}>
                  <div
                    className={`max-w-[80%] rounded-2xl border px-4 py-3 ${
                      isHeather ? 'border-gray-200 bg-white' : 'border-[#cce3f7] bg-[#E6F1FB]'
                    }`}
                  >
                    <p className="mb-1.5 flex flex-wrap items-center gap-2 text-xs font-semibold uppercase tracking-[0.13em] text-[#7d8590]">
                      {isHeather ? 'AI Agent' : 'Patient'}
                      <span className="font-medium normal-case tracking-normal tabular-nums text-gray-600">
                        {new Date(msg.timestamp).toLocaleTimeString()}
                      </span>
                    </p>
                    <p className="whitespace-pre-wrap break-words text-[15px] leading-relaxed text-[var(--fg)]">{msg.content}</p>
                  </div>
                </div>
              );
            })}
            <div ref={messagesEndRef} />
          </div>
        )}
      </div>

      {/* Info Footer */}
      <div className="border-t border-gray-200 bg-gray-50 px-6 py-3">
        <p className="text-[13px] text-gray-600">
          Showing last {messages.length} messages • Session: {sessionId.substring(0, 16)}...
        </p>
      </div>
    </div>
  );
}

