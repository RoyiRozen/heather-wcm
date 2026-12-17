/**
 * Patient-Facing Chat Interface
 * Redesigned to match MedComm design system
 */

import { useState, useEffect, useRef } from 'react';
import { AlertTriangle, MessageCircle, Mic, Paperclip, Send, User, Volume2, X } from 'lucide-react';
import { useI18n } from './lib/i18n';
import { api } from './api';

interface Message {
  id: string;
  direction: 'inbound' | 'outbound';
  body: string;
  timestamp: string;
}

export default function PatientApp() {
  const { t, language, setLanguage } = useI18n();
  const [patientId, setPatientId] = useState<string>('');
  const [messages, setMessages] = useState<Message[]>([]);
  const [inputMessage, setInputMessage] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const urlParams = new URLSearchParams(window.location.search);
    const id = urlParams.get('patientId');
    if (id) {
      setPatientId(id);
      // Patient starts with a clean slate - no message history loaded
      // History is kept in backend for case managers to review
      setMessages([]);
    }
  }, []);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  const handleSendMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!inputMessage.trim() || !patientId) return;

    const userMessage = inputMessage.trim();
    setError(null); // Clear any previous errors
    
    // Add user message immediately to current session
    const tempUserMsg: Message = {
      id: `temp-${Date.now()}`,
      direction: 'inbound',
      body: userMessage,
      timestamp: new Date().toISOString(),
    };
    setMessages(prev => [...prev, tempUserMsg]);

    try {
      setLoading(true);
      console.log('[PatientApp] Sending message:', userMessage);
      
      const response = await api.sendPatientMessage(patientId, userMessage);
      console.log('[PatientApp] Send message response:', response);
      
      // Clear input only after successful send
      setInputMessage('');
      
      // Remove temp message and add the real one with AI response
      setMessages(prev => {
        const filtered = prev.filter(m => m.id !== tempUserMsg.id);
        
        // Add the user's message (saved to backend)
        const userMsg: Message = {
          id: `msg-${Date.now()}-user`,
          direction: 'inbound',
          body: userMessage,
          timestamp: new Date().toISOString(),
        };
        
        // Add the AI response
        const aiMsg: Message = {
          id: `msg-${Date.now()}-ai`,
          direction: 'outbound',
          body: response.reply || 'I understand.',
          timestamp: new Date().toISOString(),
        };
        
        return [...filtered, userMsg, aiMsg];
      });
      
      setError(null); // Clear error on success
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : 'Failed to send message. Please try again.';
      console.error('[PatientApp] Error sending message:', err);
      setError(errorMessage);
      // Remove temp message on error but don't clear input so user can retry
      setMessages(prev => prev.filter(m => m.id !== tempUserMsg.id));
    } finally {
      setLoading(false);
    }
  };

  if (!patientId) {
    return (
      <div className="mc-app flex min-h-screen items-center justify-center bg-soft-gradient px-4 font-[Poppins]">
        <div className="w-full max-w-md rounded-[20px] border border-slate-200/70 bg-white/95 px-8 py-10 text-center shadow-[var(--shadow-md)]">
          <div className="mb-3 text-2xl font-bold">
            <span className="text-gradient">AI Care Companion</span>
          </div>
          <p className="text-[15px] text-slate-600">{t('patientApp.accessFromDashboard')}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="mc-app flex min-h-screen flex-col bg-soft-gradient font-[Poppins]">
      {/* Header - Centered & Gradient */}
      <div className="relative flex flex-col items-center px-4 pb-4 pt-4 text-center md:pt-8">
        <h1 className="text-3xl md:text-4xl font-bold mb-2">
          <span className="text-gradient">
            AI Care Companion
          </span>
        </h1>
        <p className="text-sm font-medium text-slate-600">
          Specialized in heart function health and prevention
        </p>
        {/* Error Toast */}
        {error && (
          <div
            role="alert"
            className="mt-3 flex max-w-full items-center gap-2 rounded-2xl border border-[#F3C9BF] bg-[#FBE7E0] py-2 pl-4 pr-2 text-sm font-medium text-[#9C3A28] shadow-[var(--shadow-md)]"
          >
            <AlertTriangle size={16} className="flex-shrink-0 text-[#D2553F]" aria-hidden="true" />
            <span className="min-w-0 break-words text-left">{error}</span>
            <button
              type="button"
              onClick={() => setError(null)}
              aria-label="Dismiss error"
              className="flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-full transition hover:bg-[#F3C9BF]/60"
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>
        )}
        
        {/* Top Right Controls */}
        <div className="order-first mb-3 flex items-center gap-3 self-end md:absolute md:right-6 md:top-6 md:mb-0">
           <select
              value={language}
              onChange={(e) => setLanguage(e.target.value as 'en' | 'es')}
              aria-label="Language"
              className="h-10 rounded-full border border-slate-200 bg-white px-3 text-sm font-medium text-slate-700 shadow-[var(--shadow-xs)] focus:border-[#4E7BA6] focus:outline-none focus:ring-2 focus:ring-[#A7CFF2]/50"
            >
              <option value="en">English</option>
              <option value="es">Español</option>
            </select>
            <div className="flex h-10 w-10 items-center justify-center rounded-full border border-slate-200 bg-white text-slate-500 shadow-[var(--shadow-xs)]" aria-hidden="true">
              <User size={20} strokeWidth={1.5} />
            </div>
        </div>
      </div>

      {/* Messages Area - Scrollable Container */}
      <div className="flex-1 overflow-hidden flex flex-col max-w-5xl mx-auto w-full px-4">
        <div className="flex-1 overflow-y-auto p-4 md:p-6 no-scrollbar" style={{ maxHeight: 'calc(100vh - 200px)' }}>
          <div className="space-y-6">
            {loading && messages.length === 0 ? (
              <div className="text-center py-12">
                <div className="inline-block h-7 w-7 animate-spin rounded-full border-[3px] border-slate-200 border-t-[#4E7BA6]" role="status" aria-label="Connecting"></div>
                <p className="mt-3 text-sm text-slate-600">Connecting...</p>
              </div>
            ) : messages.length === 0 ? (
              <div className="flex flex-col items-start mt-8">
                <div className="relative max-w-md rounded-[20px] border border-slate-200/70 bg-white p-6 shadow-[var(--shadow-md)]">
                  <div className="flex items-center gap-3 mb-3">
                     {/* Avatar */}
                     <div className="flex h-11 w-11 flex-shrink-0 items-center justify-center overflow-hidden rounded-full border border-[#FDB6AA]/40 bg-[#FDB6AA]/15">
                        <img src="/heather-avatar.png" alt="Heather" className="h-full w-full scale-[1.24] object-cover" />
                     </div>
                     <div className="min-w-0">
                       <div className="text-[15px] font-semibold leading-tight text-[#1f2b37]">Heather</div>
                       <div className="text-xs text-slate-600">AI Care Companion</div>
                     </div>
                     <div className="ml-auto flex h-8 w-8 items-center justify-center rounded-full bg-[#E6F1FB] text-[#4E7BA6]" aria-hidden="true">
                        <Volume2 size={16} />
                     </div>
                  </div>
                  <p className="mb-5 text-[15px] leading-relaxed text-slate-800">
                    Hello. I'm Heather, your AI Care Companion specialized in heart failure. I can offer general education and help you figure out the next safe step.
                  </p>
                  
                  <div className="space-y-2">
                    <p className="mb-2 flex items-center gap-2 text-[13px] font-semibold text-slate-600">
                      <MessageCircle size={16} className="text-[#4E7BA6]" aria-hidden="true" /> Quick questions you can ask:
                    </p>
                    {[
                      "What changes should I tell my care team about today?",
                      "My breathing or swelling changed. What should I do next?",
                      "How can I manage salt and fluids day to day?",
                      "How do I know when to call my care team or 911?"
                    ].map((q, idx) => (
                      <button
                        key={idx}
                        onClick={() => setInputMessage(q)}
                        className="group flex w-full items-center gap-3 rounded-xl border border-slate-200/70 bg-slate-50 px-4 py-3 text-left text-sm font-medium text-slate-700 transition-colors hover:border-[#A7CFF2] hover:bg-[#E6F1FB] hover:text-[#3F6589]"
                      >
                        <span className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-full bg-[#E6F1FB] text-xs font-semibold text-[#4E7BA6] transition-colors group-hover:bg-white" aria-hidden="true">?</span>
                        {q}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            ) : (
              messages.map((msg) => (
                <div
                  key={msg.id}
                  className={`flex ${msg.direction === 'inbound' ? 'justify-end' : 'justify-start'}`}
                >
                  <div
                    className={`max-w-[85%] md:max-w-[75%] rounded-[20px] px-5 py-4 shadow-[var(--shadow-sm)] ${
                      msg.direction === 'inbound'
                        ? 'rounded-br-md border border-[#A7CFF2]/60 bg-[#DCEAF8] text-[#17385c]'
                        : 'rounded-bl-md border border-slate-200/70 bg-white text-slate-800'
                    }`}
                  >
                    <p className="whitespace-pre-wrap break-words text-base leading-relaxed">
                      {msg.body}
                    </p>
                    <p
                      className={`text-xs mt-2 text-right ${
                        msg.direction === 'inbound' ? 'text-[#17385c]/70' : 'text-slate-500'
                      }`}
                    >
                      {new Date(msg.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                    </p>
                  </div>
                </div>
              ))
            )}
            <div ref={messagesEndRef} />
          </div>
        </div>
      </div>

      {/* Input Area */}
      <div className="border-t border-slate-200/70 bg-white/85 p-4 backdrop-blur-md md:p-6">
        <form onSubmit={handleSendMessage} className="max-w-5xl mx-auto">
          <div className="relative flex items-center rounded-2xl border border-slate-200 bg-white shadow-[var(--shadow-sm)] transition-all focus-within:border-[#4E7BA6] focus-within:ring-4 focus-within:ring-[#A7CFF2]/30">
            <input
              type="text"
              value={inputMessage}
              onChange={(e) => setInputMessage(e.target.value)}
              placeholder="Type your question here..."
              aria-label="Type your question"
              className="min-w-0 flex-1 border-0 bg-transparent px-5 py-4 text-base text-slate-800 placeholder-slate-400 shadow-none focus:border-0 focus:shadow-none focus:outline-none focus:ring-0"
              disabled={loading}
            />
            <div className="flex items-center gap-2 pr-3">
               <button type="button" aria-label="Attach a file" className="flex h-10 w-10 items-center justify-center rounded-full text-slate-500 transition-colors hover:bg-slate-100 hover:text-[#4E7BA6]">
                  <Paperclip size={20} strokeWidth={1.5} aria-hidden="true" />
               </button>
               <button type="button" aria-label="Speak your question" className="flex h-10 w-10 items-center justify-center rounded-full text-slate-500 transition-colors hover:bg-slate-100 hover:text-[#4E7BA6]">
                  <Mic size={20} strokeWidth={1.5} aria-hidden="true" />
               </button>
               <div className="mx-1 h-8 w-px bg-slate-200"></div>
               <button
                type="submit"
                disabled={!inputMessage.trim() || loading}
                className="flex h-11 items-center gap-2 rounded-xl bg-[#1f2b37] px-5 text-sm font-semibold text-white transition-colors hover:bg-[#2a3a4a] disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-[#1f2b37]"
              >
                <span>Send</span>
                <Send size={16} aria-hidden="true" />
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
