/**
 * Protocol Timeline View Component
 * Detailed view of a protocol showing all touchpoints, their status,
 * transcripts, and ability to execute/reschedule/skip touchpoints
 */

import React, { useState, useEffect } from 'react';
import {
  getProtocolTimeline,
  getTouchpointDetails,
  executeTouchpoint,
  rescheduleTouchpoint,
  skipTouchpoint,
  updateTouchpoint,
  generateTouchpointNote,
  type TimelineResponse,
  type TimelineTouchpoint,
  type TouchpointDetails,
  type InteractionSeverity,
} from '../api';
import ConversationScorecard from './ConversationScorecard';

interface ProtocolTimelineViewProps {
  protocolId: string;
  protocolName?: string;
  initialSelectedTouchpointId?: string | null;
  onClose?: () => void;
}

export default function ProtocolTimelineView({
  protocolId,
  protocolName,
  initialSelectedTouchpointId,
  onClose,
}: ProtocolTimelineViewProps) {
  const [timeline, setTimeline] = useState<TimelineResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedTouchpoint, setSelectedTouchpoint] = useState<string | null>(
    initialSelectedTouchpointId || null
  );
  const [touchpointDetails, setTouchpointDetails] = useState<TouchpointDetails | null>(null);
  const [detailsLoading, setDetailsLoading] = useState(false);
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const [showRescheduleModal, setShowRescheduleModal] = useState<string | null>(null);
  const [rescheduleDate, setRescheduleDate] = useState('');
  const [rescheduleTime, setRescheduleTime] = useState('09:00');

  useEffect(() => {
    loadTimeline();
  }, [protocolId]);

  useEffect(() => {
    if (selectedTouchpoint) {
      loadTouchpointDetails(selectedTouchpoint);
    } else {
      setTouchpointDetails(null);
    }
  }, [selectedTouchpoint]);

  async function loadTimeline() {
    try {
      setLoading(true);
      setError(null);
      const data = await getProtocolTimeline(protocolId);
      setTimeline(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load timeline');
    } finally {
      setLoading(false);
    }
  }

  async function loadTouchpointDetails(touchpointId: string) {
    try {
      setDetailsLoading(true);
      const data = await getTouchpointDetails(touchpointId);
      setTouchpointDetails(data);
    } catch (err) {
      console.error('Failed to load touchpoint details:', err);
    } finally {
      setDetailsLoading(false);
    }
  }

  async function handleExecute(touchpointId: string) {
    try {
      setActionLoading(touchpointId);
      const result = await executeTouchpoint(touchpointId);
      if (result.success) {
        await loadTimeline();
        setSelectedTouchpoint(touchpointId);
      } else {
        alert(result.message || 'Failed to execute');
      }
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Failed to execute touchpoint');
    } finally {
      setActionLoading(null);
    }
  }

  async function handleReschedule(touchpointId: string) {
    if (!rescheduleDate) {
      alert('Please select a date');
      return;
    }
    try {
      setActionLoading(touchpointId);
      const dateTime = new Date(`${rescheduleDate}T${rescheduleTime}`);
      await rescheduleTouchpoint(touchpointId, dateTime.toISOString());
      setShowRescheduleModal(null);
      await loadTimeline();
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Failed to reschedule');
    } finally {
      setActionLoading(null);
    }
  }

  async function handleSkip(touchpointId: string) {
    const reason = prompt('Skip reason (optional):');
    if (reason === null) return;

    try {
      setActionLoading(touchpointId);
      await skipTouchpoint(touchpointId, reason || undefined);
      await loadTimeline();
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Failed to skip');
    } finally {
      setActionLoading(null);
    }
  }

  if (loading) {
    return (
      <div className="bg-white rounded-xl border border-[var(--border)] shadow-lg p-8">
        <div className="animate-pulse space-y-4">
          <div className="h-5 bg-gray-100 rounded w-1/3"></div>
          <div className="h-32 bg-gray-100 rounded"></div>
        </div>
      </div>
    );
  }

  if (error || !timeline) {
    return (
      <div className="bg-white rounded-xl border border-[var(--border)] shadow-lg p-8">
        <div className="text-red-600 text-sm">{error || 'Failed to load timeline'}</div>
        <button
          onClick={loadTimeline}
          className="mt-3 text-sm text-[var(--brand-primary)] font-medium hover:underline"
        >
          Retry
        </button>
      </div>
    );
  }

  const completedCount = timeline.timeline.filter((t) => t.status === 'completed').length;
  const pendingCount = timeline.timeline.filter((t) => t.status === 'pending').length;
  const skippedCount = timeline.timeline.filter((t) => t.status === 'skipped').length;

  return (
    <div className="bg-white rounded-xl border border-[var(--border)] shadow-lg overflow-hidden max-w-3xl mx-auto">
      {/* Header */}
      <div className="px-6 py-5 border-b border-[var(--border)] bg-gray-50/50">
        <div className="flex items-start justify-between">
          <div>
            <h2 className="text-lg font-bold text-[var(--fg)]">
              {protocolName || 'Protocol Timeline'}
            </h2>
            <div className="flex items-center gap-4 mt-2">
              <StatusCount count={completedCount} label="completed" variant="success" />
              <StatusCount count={pendingCount} label="pending" variant="default" />
              {skippedCount > 0 && (
                <StatusCount count={skippedCount} label="skipped" variant="muted" />
              )}
            </div>
          </div>
          {onClose && (
            <button
              onClick={onClose}
              className="p-2 hover:bg-gray-100 rounded-lg transition-colors text-gray-400 hover:text-gray-600"
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M6 18L18 6M6 6l12 12"
                />
              </svg>
            </button>
          )}
        </div>

        {/* Trend indicator */}
        {timeline.trends && (
          <div className="mt-3 flex items-center gap-4 text-sm">
            <TrendBadge trend={timeline.trends.riskTrend} />
            <span className="text-[var(--fg-muted)]">
              Engagement:{' '}
              <span className="font-semibold text-[var(--fg)]">
                {timeline.trends.engagementRate.toFixed(0)}%
              </span>
            </span>
          </div>
        )}
      </div>

      {/* Timeline */}
      <div className="p-6">
        <div className="relative">
          {/* Vertical line */}
          <div className="absolute left-[18px] top-2 bottom-2 w-px bg-gray-200"></div>

          <div className="space-y-1">
            {timeline.timeline.map((tp, idx) => (
              <TouchpointRow
                key={tp.id}
                touchpoint={tp}
                isFirst={idx === 0}
                isLast={idx === timeline.timeline.length - 1}
                isSelected={selectedTouchpoint === tp.id}
                isLoading={actionLoading === tp.id}
                onSelect={() => setSelectedTouchpoint(selectedTouchpoint === tp.id ? null : tp.id)}
                onExecute={() => handleExecute(tp.id)}
                onReschedule={() => {
                  setRescheduleDate(new Date(tp.scheduledAt).toISOString().split('T')[0]);
                  setShowRescheduleModal(tp.id);
                }}
                onSkip={() => handleSkip(tp.id)}
              />
            ))}
          </div>
        </div>
      </div>

      {/* Selected Touchpoint Details Panel */}
      {selectedTouchpoint && (
        <div className="border-t border-[var(--border)] bg-gray-50/50 p-6">
          {detailsLoading ? (
            <div className="animate-pulse space-y-3">
              <div className="h-4 bg-gray-200 rounded w-1/4"></div>
              <div className="h-20 bg-gray-200 rounded"></div>
            </div>
          ) : touchpointDetails && timeline?.timeline ? (
            <TouchpointDetailsPanel
              details={touchpointDetails}
              timelineItem={timeline.timeline.find((t) => t.id === selectedTouchpoint)!}
              onRefresh={loadTimeline}
              actionLoading={actionLoading}
              setActionLoading={setActionLoading}
            />
          ) : (
            <p className="text-[var(--fg-muted)] text-sm">No details available</p>
          )}
        </div>
      )}

      {/* Reschedule Modal */}
      {showRescheduleModal && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-xl border border-[var(--border)] shadow-xl p-6 max-w-sm w-full">
            <h3 className="text-base font-bold text-[var(--fg)] mb-4">Reschedule Touchpoint</h3>
            <div className="space-y-4">
              <div>
                <label className="block text-[10px] uppercase font-bold text-[var(--fg-muted)] tracking-wider mb-1.5">
                  Date
                </label>
                <input
                  type="date"
                  value={rescheduleDate}
                  onChange={(e) => setRescheduleDate(e.target.value)}
                  className="w-full px-3 py-2 border border-[var(--border)] rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
                />
              </div>
              <div>
                <label className="block text-[10px] uppercase font-bold text-[var(--fg-muted)] tracking-wider mb-1.5">
                  Time
                </label>
                <input
                  type="time"
                  value={rescheduleTime}
                  onChange={(e) => setRescheduleTime(e.target.value)}
                  className="w-full px-3 py-2 border border-[var(--border)] rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
                />
              </div>
            </div>
            <div className="flex justify-end gap-3 mt-6">
              <button
                onClick={() => setShowRescheduleModal(null)}
                className="px-4 py-2 text-sm font-medium text-[var(--fg-muted)] hover:text-[var(--fg)] transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={() => handleReschedule(showRescheduleModal)}
                disabled={actionLoading === showRescheduleModal}
                className="px-4 py-2 bg-[var(--brand-primary)] text-white rounded-lg text-sm font-medium hover:opacity-90 disabled:opacity-50 transition-opacity"
              >
                {actionLoading === showRescheduleModal ? 'Saving...' : 'Reschedule'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// Sub-components

function StatusCount({
  count,
  label,
  variant,
}: {
  count: number;
  label: string;
  variant: 'success' | 'default' | 'muted';
}) {
  const colors = {
    success: 'text-green-600',
    default: 'text-[var(--fg-muted)]',
    muted: 'text-gray-400',
  };
  return (
    <span className={`text-sm ${colors[variant]}`}>
      <span className="font-semibold">{count}</span> {label}
    </span>
  );
}

function TrendBadge({ trend }: { trend: 'improving' | 'stable' | 'declining' }) {
  const config = {
    improving: { icon: 'trending_up', color: 'text-green-600 bg-green-50', label: 'Improving' },
    stable: { icon: 'trending_flat', color: 'text-gray-600 bg-gray-100', label: 'Stable' },
    declining: {
      icon: 'trending_down',
      color: 'text-amber-600 bg-amber-50',
      label: 'Needs attention',
    },
  };
  const { color, label } = config[trend];
  const icons = {
    improving: (
      <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth={2}
          d="M13 7h8m0 0v8m0-8l-8 8-4-4-6 6"
        />
      </svg>
    ),
    stable: (
      <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 12h14" />
      </svg>
    ),
    declining: (
      <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth={2}
          d="M13 17h8m0 0V9m0 8l-8-8-4 4-6-6"
        />
      </svg>
    ),
  };
  return (
    <span
      className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium ${color}`}
    >
      {icons[trend]}
      {label}
    </span>
  );
}

interface TouchpointRowProps {
  touchpoint: TimelineTouchpoint;
  isFirst: boolean;
  isLast: boolean;
  isSelected: boolean;
  isLoading: boolean;
  onSelect: () => void;
  onExecute: () => void;
  onReschedule: () => void;
  onSkip: () => void;
}

function TouchpointRow({
  touchpoint,
  isSelected,
  isLoading,
  onSelect,
  onExecute,
  onReschedule,
  onSkip,
}: TouchpointRowProps) {
  const isPending = touchpoint.status === 'pending';
  const isCompleted = touchpoint.status === 'completed';
  const isSkipped = touchpoint.status === 'skipped';
  const scheduledDate = new Date(touchpoint.scheduledAt);
  const isOverdue = isPending && scheduledDate < new Date();
  const severity = touchpoint.checklist?.severity as InteractionSeverity | undefined;
  const outcome = touchpoint.checklist?.outcome;

  const getOutcomeStyle = (outcome: string | null | undefined) => {
    if (!outcome) return null;
    const lower = outcome.toLowerCase();
    if (lower.includes('no answer') || lower.includes('no_answer'))
      return { label: 'No Answer', classes: 'bg-amber-100 text-amber-700 border-amber-200' };
    if (lower.includes('voicemail'))
      return { label: 'Voicemail', classes: 'bg-amber-100 text-amber-700 border-amber-200' };
    if (lower.includes('busy'))
      return { label: 'Busy', classes: 'bg-amber-100 text-amber-700 border-amber-200' };
    if (lower.includes('failed'))
      return { label: 'Failed', classes: 'bg-red-100 text-red-700 border-red-200' };
    if (lower.includes('completed'))
      return { label: 'Completed', classes: 'bg-green-100 text-green-700 border-green-200' };
    return {
      label: outcome.replace(/_/g, ' '),
      classes: 'bg-gray-100 text-gray-700 border-gray-200',
    };
  };

  const outcomeStyle = getOutcomeStyle(outcome);

  return (
    <div
      className={`relative pl-12 py-3 pr-4 rounded-lg transition-all cursor-pointer
        ${isSelected ? 'bg-blue-50/50 ring-1 ring-blue-200' : 'hover:bg-gray-50'}
      `}
    >
      {/* Node */}
      <div
        className={`absolute left-2.5 top-4 w-6 h-6 rounded-full border-2 flex items-center justify-center bg-white
        ${
          isCompleted
            ? severity === 'red'
              ? 'border-red-400 bg-red-50'
              : severity === 'yellow'
                ? 'border-amber-400 bg-amber-50'
                : 'border-green-400 bg-green-50'
            : isSkipped
              ? 'border-gray-300 bg-gray-100'
              : isOverdue
                ? 'border-amber-400 bg-amber-50'
                : 'border-gray-300'
        }
      `}
      >
        {isCompleted && (
          <svg
            className={`w-3 h-3 ${severity === 'red' ? 'text-red-500' : severity === 'yellow' ? 'text-amber-500' : 'text-green-500'}`}
            fill="currentColor"
            viewBox="0 0 20 20"
          >
            <path
              fillRule="evenodd"
              d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z"
              clipRule="evenodd"
            />
          </svg>
        )}
        {isSkipped && (
          <svg className="w-3 h-3 text-gray-400" fill="currentColor" viewBox="0 0 20 20">
            <path
              fillRule="evenodd"
              d="M4.293 4.293a1 1 0 011.414 0L10 8.586l4.293-4.293a1 1 0 111.414 1.414L11.414 10l4.293 4.293a1 1 0 01-1.414 1.414L10 11.414l-4.293 4.293a1 1 0 01-1.414-1.414L8.586 10 4.293 5.707a1 1 0 010-1.414z"
              clipRule="evenodd"
            />
          </svg>
        )}
        {isPending && !isOverdue && <div className="w-2 h-2 rounded-full bg-gray-300"></div>}
        {isOverdue && (
          <svg className="w-3 h-3 text-amber-500" fill="currentColor" viewBox="0 0 20 20">
            <path
              fillRule="evenodd"
              d="M10 18a8 8 0 100-16 8 8 0 000 16zm1-12a1 1 0 10-2 0v4a1 1 0 00.293.707l2.828 2.829a1 1 0 101.415-1.415L11 9.586V6z"
              clipRule="evenodd"
            />
          </svg>
        )}
      </div>

      {/* Content */}
      <div className="flex items-center justify-between" onClick={onSelect}>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2.5">
            <ChannelBadge channel={touchpoint.channel || 'sms'} />
            <span className="text-sm font-semibold text-[var(--fg)]">
              Day {touchpoint.dayOffset}
            </span>
            <span className="text-sm text-[var(--fg-muted)] capitalize truncate">
              {touchpoint.purpose?.replace(/_/g, ' ')}
            </span>
            {outcomeStyle && (
              <span
                className={`px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider rounded border ${outcomeStyle.classes}`}
              >
                {outcomeStyle.label}
              </span>
            )}
          </div>
          <div className="flex items-center gap-2 mt-1 text-xs text-[var(--fg-muted)]">
            <span>{scheduledDate.toLocaleDateString()}</span>
            <span className="text-gray-300">|</span>
            <span>
              {scheduledDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
            </span>
            {isOverdue && <span className="text-amber-600 font-medium ml-1">Overdue</span>}
            {touchpoint.executedAt && (
              <span className="text-green-600 ml-1">
                Executed {new Date(touchpoint.executedAt).toLocaleString()}
              </span>
            )}
          </div>
        </div>

        {/* Actions for pending touchpoints */}
        {isPending && !isLoading && (
          <div className="flex items-center gap-0.5 ml-4" onClick={(e) => e.stopPropagation()}>
            <ActionButton onClick={onExecute} title="Execute Now" variant="success">
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M14.752 11.168l-3.197-2.132A1 1 0 0010 9.87v4.263a1 1 0 001.555.832l3.197-2.132a1 1 0 000-1.664z"
                />
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
                />
              </svg>
            </ActionButton>
            <ActionButton onClick={onReschedule} title="Reschedule" variant="primary">
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z"
                />
              </svg>
            </ActionButton>
            <ActionButton onClick={onSkip} title="Skip" variant="muted">
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M13 5l7 7-7 7M5 5l7 7-7 7"
                />
              </svg>
            </ActionButton>
          </div>
        )}

        {isLoading && (
          <div className="ml-4">
            <div className="animate-spin rounded-full h-5 w-5 border-2 border-gray-200 border-t-blue-600"></div>
          </div>
        )}

        {/* Expand indicator */}
        <svg
          className={`w-4 h-4 text-gray-400 ml-2 transition-transform flex-shrink-0 ${isSelected ? 'rotate-180' : ''}`}
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
        >
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
        </svg>
      </div>
    </div>
  );
}

function ChannelBadge({ channel }: { channel: 'call' | 'sms' }) {
  const isCall = channel === 'call';
  return (
    <span
      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold uppercase tracking-wide
      ${isCall ? 'bg-violet-100 text-violet-700' : 'bg-emerald-100 text-emerald-700'}
    `}
    >
      {isCall ? (
        <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M3 5a2 2 0 012-2h3.28a1 1 0 01.948.684l1.498 4.493a1 1 0 01-.502 1.21l-2.257 1.13a11.042 11.042 0 005.516 5.516l1.13-2.257a1 1 0 011.21-.502l4.493 1.498a1 1 0 01.684.949V19a2 2 0 01-2 2h-1C9.716 21 3 14.284 3 6V5z"
          />
        </svg>
      ) : (
        <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z"
          />
        </svg>
      )}
      {isCall ? 'Call' : 'SMS'}
    </span>
  );
}

function ActionButton({
  onClick,
  title,
  variant,
  children,
}: {
  onClick: () => void;
  title: string;
  variant: 'success' | 'primary' | 'muted';
  children: React.ReactNode;
}) {
  const colors = {
    success: 'text-green-600 hover:bg-green-50',
    primary: 'text-blue-600 hover:bg-blue-50',
    muted: 'text-gray-400 hover:bg-gray-100 hover:text-gray-600',
  };
  return (
    <button
      onClick={onClick}
      className={`p-2 rounded-lg transition-colors ${colors[variant]}`}
      title={title}
    >
      {children}
    </button>
  );
}

interface TouchpointDetailsPanelProps {
  details: TouchpointDetails;
  timelineItem: TimelineTouchpoint;
  onRefresh: () => Promise<void>;
  actionLoading: string | null;
  setActionLoading: (id: string | null) => void;
}

function TouchpointDetailsPanel({
  details,
  timelineItem,
  onRefresh,
  actionLoading,
  setActionLoading,
}: TouchpointDetailsPanelProps) {
  const hasTranscript = Boolean(
    details.transcript?.messages && details.transcript.messages.length > 0
  );
  const canGenerateWithoutTranscript = details.documentation?.canGenerateWithoutTranscript ?? false;
  const noteGenerationMode = details.documentation?.noteGenerationMode ?? 'llm';
  const showDocumentationSection =
    hasTranscript || Boolean(details.careManagementNote) || canGenerateWithoutTranscript;
  const [showScorecard, setShowScorecard] = useState(false);
  const [isEditing, setIsEditing] = useState(false);
  const [editedTemplate, setEditedTemplate] = useState('');
  const [editedPrompt, setEditedPrompt] = useState('');
  const [activeDocTab, setActiveDocTab] = useState<'transcript' | 'note'>('transcript');
  const [careNote, setCareNote] = useState<string | null>(details.careManagementNote || null);
  const [generatingNote, setGeneratingNote] = useState(false);

  useEffect(() => {
    setEditedTemplate(details.touchpoint.messageTemplate || '');
    setEditedPrompt(details.touchpoint.promptOverride || '');
    setIsEditing(false);
    setCareNote(details.careManagementNote || null);
    setActiveDocTab(hasTranscript ? 'transcript' : 'note');
  }, [details.scheduledTouchpoint.id, details.careManagementNote, hasTranscript]);

  async function handleSave() {
    try {
      setActionLoading(details.scheduledTouchpoint.id);
      await updateTouchpoint(details.scheduledTouchpoint.id, {
        messageTemplate: editedTemplate,
        promptOverride: editedPrompt,
      });
      await onRefresh();
      setIsEditing(false);
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Failed to save changes');
    } finally {
      setActionLoading(null);
    }
  }

  async function handleGenerateNote() {
    try {
      setGeneratingNote(true);
      const result = await generateTouchpointNote(details.scheduledTouchpoint.id);
      if (result.success) {
        setCareNote(result.careManagementNote);
        setActiveDocTab('note');
      }
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Failed to generate care note');
    } finally {
      setGeneratingNote(false);
    }
  }
  const isPending = details.scheduledTouchpoint.status === 'pending';

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <ChannelBadge channel={details.touchpoint.channel || 'sms'} />
          <h3 className="font-semibold text-[var(--fg)]">Day {details.touchpoint.dayOffset}</h3>
        </div>
      </div>
      {/* Conversation Summary */}
      {timelineItem.checklist?.summary && (
        <div className="bg-blue-50/50 rounded-lg p-4 border border-blue-100">
          <p className="text-[10px] uppercase font-bold text-blue-600 tracking-wider mb-2">
            AI Conversation Summary
          </p>
          <p className="text-sm text-blue-900 leading-relaxed font-medium italic">
            "{timelineItem.checklist.summary}"
          </p>
        </div>
      )}

      {/* Message Template (for SMS) */}
      {details.touchpoint.messageTemplate && (
        <div className="bg-white rounded-lg p-4 border border-[var(--border)]">
          <div className="flex items-center justify-between mb-2">
            <p className="text-[10px] uppercase font-bold text-[var(--fg-muted)] tracking-wider">
              Message Template
            </p>
            {isPending && !isEditing && (
              <button
                onClick={() => setIsEditing(true)}
                className="text-xs text-[var(--brand-primary)] font-medium hover:underline"
              >
                Edit
              </button>
            )}
          </div>
          {isEditing ? (
            <div className="space-y-3">
              <textarea
                value={editedTemplate}
                onChange={(e) => setEditedTemplate(e.target.value)}
                className="w-full h-32 text-sm p-3 border border-[var(--border)] rounded-md focus:ring-2 focus:ring-[var(--brand-primary)] focus:border-transparent outline-none resize-none"
                placeholder="Enter message template..."
              />
              <div className="flex justify-end gap-2">
                <button
                  onClick={() => setIsEditing(false)}
                  className="px-3 py-1.5 text-xs text-[var(--fg-muted)] hover:bg-gray-100 rounded-md transition-colors"
                >
                  Cancel
                </button>
                <button
                  onClick={handleSave}
                  disabled={!!actionLoading}
                  className="px-3 py-1.5 text-xs bg-[var(--brand-primary)] text-white rounded-md hover:opacity-90 transition-opacity flex items-center gap-1"
                >
                  {actionLoading === details.scheduledTouchpoint.id ? (
                    <svg className="animate-spin h-3 w-3" fill="none" viewBox="0 0 24 24">
                      <circle
                        className="opacity-25"
                        cx="12"
                        cy="12"
                        r="10"
                        stroke="currentColor"
                        strokeWidth="4"
                      />
                      <path
                        className="opacity-75"
                        fill="currentColor"
                        d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
                      />
                    </svg>
                  ) : null}
                  Save Change
                </button>
              </div>
            </div>
          ) : (
            <p className="text-sm text-[var(--fg)] leading-relaxed">
              {details.touchpoint.messageTemplate}
            </p>
          )}
        </div>
      )}

      {details.touchpoint.promptOverride && (
        <div className="bg-white rounded-lg p-4 border border-[var(--border)] mt-4">
          <div className="flex items-center justify-between mb-2">
            <p className="text-[10px] uppercase font-bold text-[var(--fg-muted)] tracking-wider">
              Call Guidance / Prompt
            </p>
            {isPending && !isEditing && (
              <button
                onClick={() => setIsEditing(true)}
                className="text-xs text-[var(--brand-primary)] font-medium hover:underline"
              >
                Edit
              </button>
            )}
          </div>
          {isEditing ? (
            <div className="space-y-3">
              <textarea
                value={editedPrompt}
                onChange={(e) => setEditedPrompt(e.target.value)}
                className="w-full h-32 text-sm p-3 border border-[var(--border)] rounded-md focus:ring-2 focus:ring-[var(--brand-primary)] focus:border-transparent outline-none resize-none"
                placeholder="Enter custom call instructions..."
              />
              <div className="flex justify-end gap-2">
                <button
                  onClick={() => setIsEditing(false)}
                  className="px-3 py-1.5 text-xs text-[var(--fg-muted)] hover:bg-gray-100 rounded-md transition-colors"
                >
                  Cancel
                </button>
                <button
                  onClick={handleSave}
                  disabled={!!actionLoading}
                  className="px-3 py-1.5 text-xs bg-[var(--brand-primary)] text-white rounded-md hover:opacity-90 transition-opacity"
                >
                  Save Change
                </button>
              </div>
            </div>
          ) : (
            <p className="text-sm text-[var(--fg)] leading-relaxed italic">
              {details.touchpoint.promptOverride}
            </p>
          )}
        </div>
      )}

      {/* Checklist Scorecard */}
      {timelineItem.checklist && (
        <div className="bg-white rounded-lg border border-[var(--border)] overflow-hidden shadow-sm">
          <div
            className="p-4 flex items-center justify-between cursor-pointer hover:bg-gray-50 transition-colors"
            onClick={() => setShowScorecard(!showScorecard)}
          >
            <div className="flex items-center gap-3">
              <div
                className={`w-10 h-10 rounded-full flex items-center justify-center font-bold text-lg
                ${
                  timelineItem.checklist.overallScore! >= 80
                    ? 'bg-green-100 text-green-700'
                    : timelineItem.checklist.overallScore! >= 60
                      ? 'bg-yellow-100 text-yellow-700'
                      : 'bg-red-100 text-red-700'
                }`}
              >
                {Math.round(timelineItem.checklist.overallScore!)}
              </div>
              <div>
                <h4 className="text-sm font-semibold text-[var(--fg)]">
                  Interaction Quality Score
                </h4>
                <p className="text-xs text-[var(--fg-muted)]">
                  {timelineItem.checklist.completedItems} / {timelineItem.checklist.totalItems}{' '}
                  items addressed
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <span
                className={`px-2 py-0.5 rounded text-[10px] font-bold uppercase
                ${
                  timelineItem.checklist.severity === 'green'
                    ? 'bg-green-100 text-green-700'
                    : timelineItem.checklist.severity === 'yellow'
                      ? 'bg-yellow-100 text-yellow-700'
                      : 'bg-red-100 text-red-700'
                }`}
              >
                {timelineItem.checklist.severity}
              </span>
              <svg
                className={`w-4 h-4 text-[var(--fg-muted)] transition-transform ${showScorecard ? 'rotate-180' : ''}`}
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M19 9l-7 7-7-7"
                />
              </svg>
            </div>
          </div>

          {showScorecard && (
            <div className="p-4 bg-gray-50 border-t border-[var(--border)]">
              <ConversationScorecard checklistId={timelineItem.checklist.id} />
            </div>
          )}
        </div>
      )}

      {/* View Full Summary link (for completed interactions with checklists) */}
      {timelineItem.checklist?.id && (
        <a
          href={`/interaction/${timelineItem.checklist.id}/summary`}
          onClick={(e) => {
            e.preventDefault();
            window.history.pushState({}, '', `/interaction/${timelineItem.checklist!.id}/summary`);
            window.dispatchEvent(new PopStateEvent('popstate'));
          }}
          className="flex items-center justify-center gap-2 py-2.5 px-4 text-sm font-medium text-[var(--brand-primary)] bg-[var(--brand-primary)]/5 border border-[var(--brand-primary)]/20 rounded-lg hover:bg-[var(--brand-primary)]/10 transition-colors"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
            <path
              d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          View Full Summary &amp; Actions
        </a>
      )}

      {/* Documentation Section - Tabbed Interface */}
      {showDocumentationSection && (
        <div className="bg-white rounded-lg border border-[var(--border)] overflow-hidden">
          {/* Tab Headers */}
          <div className="flex border-b border-[var(--border)]">
            {hasTranscript && (
              <button
                onClick={() => setActiveDocTab('transcript')}
                className={`flex-1 px-4 py-3 text-sm font-medium transition-colors ${
                  activeDocTab === 'transcript'
                    ? 'text-[var(--brand-primary)] border-b-2 border-[var(--brand-primary)] bg-white'
                    : 'text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-gray-50'
                }`}
              >
                <div className="flex items-center justify-center gap-2">
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={2}
                      d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z"
                    />
                  </svg>
                  Transcript
                </div>
              </button>
            )}
            <button
              onClick={() => setActiveDocTab('note')}
              className={`flex-1 px-4 py-3 text-sm font-medium transition-colors ${
                activeDocTab === 'note'
                  ? 'text-[var(--brand-primary)] border-b-2 border-[var(--brand-primary)] bg-white'
                  : 'text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-gray-50'
              }`}
            >
              <div className="flex items-center justify-center gap-2">
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"
                  />
                </svg>
                Care Note
                {careNote && <span className="w-2 h-2 bg-green-500 rounded-full"></span>}
              </div>
            </button>
          </div>

          {/* Tab Content */}
          <div className="p-4">
            {activeDocTab === 'transcript' && (
              <div className="space-y-2 max-h-80 overflow-y-auto custom-scrollbar">
                {details
                  .transcript!.messages.filter((msg) => msg.role !== 'system')
                  .map((msg, idx) => (
                    <div
                      key={idx}
                      className={`p-3 rounded-lg ${
                        msg.role === 'user'
                          ? 'bg-blue-50 border border-blue-100 ml-8'
                          : 'bg-white border border-[var(--border)] mr-8'
                      }`}
                    >
                      <div className="flex items-center justify-between mb-1">
                        <span className="text-[10px] uppercase font-bold text-[var(--fg-muted)] tracking-wider">
                          {msg.role === 'user' ? 'Patient' : 'AI Assistant'}
                        </span>
                        {msg.timestamp && (
                          <span className="text-xs text-[var(--fg-muted)]">
                            {new Date(msg.timestamp).toLocaleTimeString()}
                          </span>
                        )}
                      </div>
                      <p className="text-sm text-[var(--fg)]">{msg.content}</p>
                    </div>
                  ))}
              </div>
            )}

            {activeDocTab === 'note' && (
              <div>
                {careNote ? (
                  <div className="prose prose-sm max-w-none max-h-80 overflow-y-auto custom-scrollbar">
                    <pre className="whitespace-pre-wrap text-sm text-[var(--fg)] font-sans bg-gray-50 p-4 rounded-lg border border-gray-100">
                      {careNote}
                    </pre>
                  </div>
                ) : (
                  <div className="text-center py-8">
                    <svg
                      className="mx-auto h-12 w-12 text-gray-300 mb-4"
                      fill="none"
                      stroke="currentColor"
                      viewBox="0 0 24 24"
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth={1.5}
                        d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"
                      />
                    </svg>
                    <p className="text-sm text-[var(--fg-muted)] mb-4">
                      No care management note generated yet
                    </p>
                    <button
                      onClick={handleGenerateNote}
                      disabled={generatingNote}
                      className="inline-flex items-center px-4 py-2 bg-[var(--brand-primary)] text-white rounded-lg text-sm font-medium hover:opacity-90 transition-opacity disabled:opacity-50"
                    >
                      {generatingNote ? (
                        <>
                          <svg
                            className="animate-spin -ml-1 mr-2 h-4 w-4 text-white"
                            fill="none"
                            viewBox="0 0 24 24"
                          >
                            <circle
                              className="opacity-25"
                              cx="12"
                              cy="12"
                              r="10"
                              stroke="currentColor"
                              strokeWidth="4"
                            ></circle>
                            <path
                              className="opacity-75"
                              fill="currentColor"
                              d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
                            ></path>
                          </svg>
                          Generating Note...
                        </>
                      ) : (
                        <>
                          <svg
                            className="w-4 h-4 mr-2"
                            fill="none"
                            stroke="currentColor"
                            viewBox="0 0 24 24"
                          >
                            <path
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              strokeWidth={2}
                              d="M13 10V3L4 14h7v7l9-11h-7z"
                            />
                          </svg>
                          {noteGenerationMode === 'deterministic'
                            ? 'Generate TCM Outreach Note'
                            : 'Generate Care Note'}
                        </>
                      )}
                    </button>
                    <p className="text-xs text-gray-400 mt-2">
                      {noteGenerationMode === 'deterministic'
                        ? 'Creates a deterministic TCM unsuccessful outreach note from call metadata.'
                        : 'Uses AI to create a structured medical note from the transcript.'}
                    </p>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* No transcript message */}
      {!showDocumentationSection && details.scheduledTouchpoint.status === 'completed' && (
        <div className="text-center py-8">
          <svg
            className="mx-auto h-10 w-10 text-gray-300 mb-3"
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={1.5}
              d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z"
            />
          </svg>
          <p className="text-sm text-[var(--fg-muted)]">
            No transcript recorded for this interaction
          </p>
        </div>
      )}

      {/* Pending state */}
      {details.scheduledTouchpoint.status === 'pending' && (
        <div className="text-center py-8">
          <svg
            className="mx-auto h-10 w-10 text-gray-300 mb-3"
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={1.5}
              d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z"
            />
          </svg>
          <p className="text-sm text-[var(--fg-muted)]">This touchpoint hasn't been executed yet</p>
          <p className="text-xs text-gray-400 mt-1">
            Scheduled for {new Date(details.scheduledTouchpoint.scheduledAt).toLocaleString()}
          </p>
        </div>
      )}
    </div>
  );
}
