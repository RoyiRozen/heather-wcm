import React, { useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import {
  api,
  getProtocolCompletion,
  getPatientProtocolGraph,
  getPatientProtocols,
  getProtocolTimeline,
  pauseProtocol,
  resumeProtocol,
  cancelProtocol,
  startProtocolEngagement,
  executeTouchpoint,
  rescheduleTouchpoint,
  skipTouchpoint,
  type PatientProtocol,
  type PatientProtocolGraphResponse,
  type ProtocolCompletionMetrics,
  type TimelineResponse,
} from '../api';
import {
  ClipboardList,
  Loader2,
  Maximize2,
  Minus,
  Pencil,
  Play,
  PlayCircle,
  Route,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import '../lib/command-center/tokens.css';
import ProtocolGraphCanvas from './protocols/ProtocolGraphCanvas';
import PatientProtocolGraphEditor from './protocols/PatientProtocolGraphEditor';
import { useTelephony } from '../lib/telephony';

interface ProtocolCompletionCardProps {
  patientId: string;
  patientStatus?: string;
  onAssignProtocol?: () => void;
  onProtocolCancelled?: () => void;
}

export default function ProtocolCompletionCard({
  patientId,
  patientStatus,
  onAssignProtocol,
  onProtocolCancelled,
}: ProtocolCompletionCardProps) {
  // Phone off for this site (TELEPHONY=off, WCM Phase I): no starting or triggering calls and texts.
  const telephony = useTelephony();
  const [loading, setLoading] = useState(true);
  const [protocols, setProtocols] = useState<PatientProtocol[]>([]);
  const [selectedProtocol, setSelectedProtocol] = useState<PatientProtocol | null>(null);
  const [metrics, setMetrics] = useState<ProtocolCompletionMetrics | null>(null);
  const [timeline, setTimeline] = useState<TimelineResponse | null>(null);
  const [actionLoading, setActionLoading] = useState(false);
  const [engagementStarting, setEngagementStarting] = useState(false);
  const [showFullTimeline, setShowFullTimeline] = useState(false);
  const [graphView, setGraphView] = useState<PatientProtocolGraphResponse | null>(null);

  useEffect(() => {
    loadProtocols();
  }, [patientId]);

  useEffect(() => {
    if (selectedProtocol) {
      loadMetrics(selectedProtocol.id);
      loadTimeline(selectedProtocol.id);
      loadGraph(selectedProtocol.id);
    }
  }, [selectedProtocol?.id]);

  async function loadProtocols() {
    try {
      setLoading(true);
      const data = await getPatientProtocols(patientId);
      setProtocols(data);

      // Auto-select the first active protocol
      const active = data.find(p => p.status === 'active');
      if (active) {
        setSelectedProtocol(active);
      } else if (data.length > 0) {
        setSelectedProtocol(data[0]);
      }
    } catch (err) {
      console.error('Failed to load protocols:', err);
    } finally {
      setLoading(false);
    }
  }

  async function loadMetrics(protocolId: string) {
    try {
      const data = await getProtocolCompletion(protocolId);
      setMetrics(data);
    } catch (err) {
      console.error('Failed to load metrics:', err);
      setMetrics(null);
    }
  }

  async function loadTimeline(protocolId: string) {
    try {
      const data = await getProtocolTimeline(protocolId);
      setTimeline(data);
    } catch (err) {
      console.error('Failed to load timeline:', err);
      setTimeline(null);
    }
  }

  async function loadGraph(protocolId: string) {
    try {
      const data = await getPatientProtocolGraph(protocolId);
      setGraphView(data);
    } catch (err) {
      console.error('Failed to load patient graph:', err);
      setGraphView(null);
    }
  }

  async function handlePause() {
    if (!selectedProtocol) return;
    try {
      setActionLoading(true);
      await pauseProtocol(selectedProtocol.id);
      await loadProtocols();
    } catch (err) {
      console.error('Failed to pause protocol:', err);
    } finally {
      setActionLoading(false);
    }
  }

  async function handleResume() {
    if (!selectedProtocol) return;
    try {
      setActionLoading(true);
      await resumeProtocol(selectedProtocol.id);
      await loadProtocols();
    } catch (err) {
      console.error('Failed to resume protocol:', err);
    } finally {
      setActionLoading(false);
    }
  }

  async function handleCancel() {
    if (!selectedProtocol) return;
    const reason = window.prompt('Cancellation reason (optional):');
    if (reason === null) return;

    try {
      setActionLoading(true);
      await cancelProtocol(selectedProtocol.id, reason);

      // Check if patient has any remaining active protocols
      const remaining = await getPatientProtocols(patientId);
      const hasActive = remaining.some(p => p.id !== selectedProtocol.id && (p.status === 'active' || p.status === 'paused'));
      if (!hasActive) {
        await api.updatePatient(patientId, { status: 'Not Assigned' });
      }

      await loadProtocols();
      onProtocolCancelled?.();
    } catch (err) {
      console.error('Failed to cancel protocol:', err);
    } finally {
      setActionLoading(false);
    }
  }

  async function handleStartEngagement() {
    if (!selectedProtocol) return;
    try {
      setEngagementStarting(true);
      await startProtocolEngagement(selectedProtocol.id);
      await loadProtocols();
      if (selectedProtocol) {
        await loadTimeline(selectedProtocol.id);
        await loadGraph(selectedProtocol.id);
      }
    } catch (err) {
      console.error('Failed to start engagement:', err);
    } finally {
      setEngagementStarting(false);
    }
  }

  async function handleExecuteNow(touchpointId: string) {
    try {
      setActionLoading(true);
      await executeTouchpoint(touchpointId);
      await loadProtocols();
      if (selectedProtocol) {
        await loadTimeline(selectedProtocol.id);
        await loadGraph(selectedProtocol.id);
      }
    } catch (err) {
      console.error('Failed to execute touchpoint:', err);
      alert('Failed to execute touchpoint: ' + (err instanceof Error ? err.message : String(err)));
    } finally {
      setActionLoading(false);
    }
  }

  // Check if engagement has started (any touchpoints executed)
  const hasStartedEngagement = Object.values(graphView?.runtime || {}).some((entry) => !!entry.executedAt);

  // Find the next pending touchpoint
  const nextTouchpoint = timeline?.timeline?.find(tp => tp.status === 'pending');

  if (loading) {
    return (
      <div className="cc-portal space-y-4" role="status" aria-label="Loading journey">
        <div className="cc-skel h-5 w-1/3 rounded-md" />
        <div className="cc-skel h-24 rounded-xl" />
      </div>
    );
  }

  if (protocols.length === 0 || patientStatus === 'Not Assigned') {
    return (
      <div className="cc-portal space-y-4">
        <div className="flex items-center gap-2">
          <Route size={16} style={{ color: 'var(--cc-sky-deep)' }} aria-hidden />
          <h3 className="cc-display min-w-0 flex-1 truncate" style={{ fontSize: 16, fontWeight: 600 }}>Journey</h3>
        </div>
        <div className="cc-empty rounded-xl" style={{ border: '1px dashed var(--cc-line-strong)', padding: '32px 24px' }}>
          <ClipboardList size={28} style={{ color: 'var(--cc-ink-faint)' }} aria-hidden />
          <strong>No active care journey yet</strong>
          {onAssignProtocol ? (
            <button type="button" onClick={onAssignProtocol} className="cc-btn cc-btn--sky mt-3">
              Set Up Journey
            </button>
          ) : (
            <p className="max-w-[46ch]">
              A journey is assigned automatically based on the patient&rsquo;s health system and department.
            </p>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="cc-portal space-y-4">
      {/* Header */}
      <div className="flex items-center gap-2">
        <Route size={16} style={{ color: 'var(--cc-sky-deep)' }} aria-hidden />
        <h3 className="cc-display min-w-0 flex-1 truncate" style={{ fontSize: 16, fontWeight: 600 }}>Journey</h3>
      </div>

      {/* Content */}
      {selectedProtocol && (
        <div className="border border-[var(--border)] rounded-xl overflow-hidden">
          {/* Protocol Header */}
          <div className="px-5 py-4 bg-gray-50/50 border-b border-[var(--border)]">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <h4 className="text-[15px] font-semibold text-[var(--fg)] break-words">
                  {selectedProtocol.template?.name || 'Protocol'}
                </h4>
                <p className="text-[13px] text-[var(--fg-muted)] mt-0.5">
                  Started {new Date(selectedProtocol.startDate).toLocaleDateString()}
                </p>
              </div>
              <StatusBadge status={selectedProtocol.status} />
            </div>
          </div>

          {/* Metrics */}
          {metrics && (
            <div className="p-5 space-y-5">
              {/* Progress Score */}
              <div className="flex items-center gap-4">
                <div className="flex-1">
                  <p className="cc-eyebrow mb-1.5">
                    Care Plan Progress
                  </p>
                  <div className="flex items-baseline gap-1">
                    <span className="text-3xl font-semibold tabular-nums text-[var(--brand-primary)]">
                      {metrics.overallCompletion.toFixed(0)}
                    </span>
                    <span className="text-sm font-medium text-[var(--fg-muted)]">%</span>
                  </div>
                  {timeline?.trends && (
                    <TrendIndicator trend={timeline.trends.riskTrend} />
                  )}
                </div>
                <ScoreRing value={metrics.overallCompletion} />
              </div>

              {/* Progress Bars */}
              <div className="grid gap-4 [grid-template-columns:repeat(auto-fit,minmax(180px,1fr))]">
                <MetricCard
                  label="Touchpoints"
                  value={`${metrics.horizontal.completed}/${metrics.horizontal.total}`}
                  progress={metrics.horizontal.completionRate}
                  color="sky"
                />
                <MetricCard
                  label="Engagement"
                  value={`${timeline?.trends?.engagementRate?.toFixed(0) ?? metrics.vertical.averageCompletionRate.toFixed(0)}%`}
                  progress={timeline?.trends?.engagementRate ?? metrics.vertical.averageCompletionRate}
                  color="lavender"
                />
              </div>

              {/* Timeline Progress */}
              {graphView?.graph?.nodes && graphView.graph.nodes.length > 0 && (
                <div className="pt-5 border-t border-[var(--border)]">
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                    <p className="cc-eyebrow">
                      Journey Graph
                    </p>
                    <button
                      onClick={() => setShowFullTimeline(true)}
                      type="button"
                      className="cc-btn cc-btn--sm"
                    >
                      <Maximize2 size={14} aria-hidden />
                      Open Graph Editor
                    </button>
                  </div>

                  <div className="h-[340px]">
                    <ProtocolGraphCanvas
                      key={selectedProtocol.id}
                      document={graphView.graph}
                      runtime={graphView.runtime}
                      editable={false}
                      compact
                    />
                  </div>

                  <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-[13px] tabular-nums text-[var(--fg-muted)]">
                    <span>
                      {Object.values(graphView.runtime).filter((entry) => entry.status === 'completed').length} completed
                    </span>
                    <span>
                      {Object.values(graphView.runtime).filter((entry) => entry.status === 'pending').length} pending
                    </span>
                    <span>
                      {Object.values(graphView.runtime).filter((entry) => entry.isEditable).length} future nodes editable
                    </span>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Caregiver Info */}
          {selectedProtocol.caregiverPhone && (
            <div className="px-5 py-4 border-t border-[var(--border)] bg-gray-50/30">
              <p className="cc-eyebrow mb-1.5">
                Caregiver
              </p>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="min-w-0 break-words text-[15px] font-medium text-[var(--fg)]">
                  {selectedProtocol.caregiverName || selectedProtocol.caregiverPhone}
                </span>
                <span className="text-[13px] capitalize text-[var(--fg-muted)]">
                  {selectedProtocol.caregiverMode?.replace(/_/g, ' ')}
                </span>
              </div>
            </div>
          )}

          {/* Actions */}
          {selectedProtocol.status !== 'completed' && selectedProtocol.status !== 'cancelled' && (
            <div className="px-5 py-4 border-t border-[var(--border)] flex flex-wrap items-center justify-between gap-3">
              {/* Left side - Start Engagement button */}
              <div>
                {selectedProtocol.status === 'active' && !hasStartedEngagement && (
                  <button
                    onClick={handleStartEngagement}
                    disabled={engagementStarting || actionLoading || telephony.off}
                    title={telephony.reason ?? undefined}
                    type="button"
                    className="cc-btn cc-btn--sky"
                  >
                    {engagementStarting ? (
                      <>
                        <Loader2 size={16} className="animate-spin" aria-hidden />
                        Starting...
                      </>
                    ) : (
                      <>
                        <PlayCircle size={16} aria-hidden />
                        Start Engagement
                      </>
                    )}
                  </button>
                )}
                {selectedProtocol.status === 'active' && hasStartedEngagement && nextTouchpoint && (
                  <div className="flex gap-2">
                    <button
                      onClick={() => {
                        if (window.confirm(`Trigger "Day ${nextTouchpoint.dayOffset} ${nextTouchpoint.purpose}" now?`)) {
                          handleExecuteNow(nextTouchpoint.id);
                        }
                      }}
                      disabled={actionLoading || telephony.off}
                      title={telephony.reason ?? undefined}
                      type="button"
                      className="cc-btn cc-btn--sky"
                    >
                      <Play size={15} aria-hidden />
                      Trigger Next
                    </button>
                    <button
                      onClick={() => {
                        setShowFullTimeline(true);
                      }}
                      disabled={actionLoading}
                      type="button"
                      className="cc-btn"
                    >
                      <Pencil size={15} aria-hidden />
                      Modify
                    </button>
                  </div>
                )}
                {selectedProtocol.status === 'paused' && (
                  <button
                    onClick={handleResume}
                    disabled={actionLoading}
                    type="button"
                    className="cc-btn cc-btn--sky"
                  >
                    <PlayCircle size={16} aria-hidden />
                    Resume Journey
                  </button>
                )}
              </div>
              {/* Right side - Pause/Cancel buttons */}
              <div className="flex gap-2">
                {selectedProtocol.status === 'active' && (
                  <button
                    onClick={handlePause}
                    disabled={actionLoading}
                    type="button"
                    className="cc-btn"
                  >
                    Pause
                  </button>
                )}
                <button
                  onClick={handleCancel}
                  disabled={actionLoading}
                  type="button"
                  className="cc-btn"
                  style={{ color: 'var(--cc-red)' }}
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Full Timeline Modal */}
      {showFullTimeline && selectedProtocol && createPortal(
        <div
          className="cc-portal fixed inset-0 flex items-start justify-center z-[1000] p-4 overflow-y-auto"
          style={{ background: 'rgba(31,43,55,.45)', backdropFilter: 'blur(3px)' }}
        >
          <div className="w-full max-w-[1600px] my-4">
            <PatientProtocolGraphEditor
              protocolId={selectedProtocol.id}
              protocolName={selectedProtocol.template?.name}
              onClose={() => {
                setShowFullTimeline(false);
                loadTimeline(selectedProtocol.id);
                loadGraph(selectedProtocol.id);
              }}
              onSaved={() => {
                loadTimeline(selectedProtocol.id);
                loadGraph(selectedProtocol.id);
              }}
            />
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}

// Sub-components

function StatusBadge({ status }: { status: string }) {
  const styles: Record<string, string> = {
    active: 'bg-sky-100 text-sky-700',
    paused: 'bg-amber-100 text-amber-700',
    completed: 'bg-green-100 text-green-700',
    cancelled: 'bg-gray-100 text-gray-600',
  };

  return (
    <span className={`shrink-0 px-2.5 py-1 rounded-full text-xs font-semibold capitalize ${styles[status] || styles.active}`}>
      {status}
    </span>
  );
}

function ScoreRing({ value }: { value: number }) {
  const radius = 32;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference * (1 - value / 100);

  return (
    <div className="w-20 h-20 relative flex items-center justify-center flex-shrink-0">
      <svg className="w-full h-full transform -rotate-90">
        <circle
          cx="40"
          cy="40"
          r={radius}
          stroke="currentColor"
          strokeWidth="6"
          fill="transparent"
          className="text-gray-100"
        />
        <circle
          cx="40"
          cy="40"
          r={radius}
          stroke="currentColor"
          strokeWidth="6"
          fill="transparent"
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          strokeLinecap="round"
          className="text-[var(--brand-primary)] transition-all duration-700 ease-out"
        />
      </svg>
      <span className="absolute text-xs font-semibold text-[var(--fg-muted)] uppercase tracking-wide">Score</span>
    </div>
  );
}

function MetricCard({
  label,
  value,
  progress,
  color
}: {
  label: string;
  value: string;
  progress: number;
  color: 'sky' | 'lavender';
}) {
  const colors = {
    sky: { bar: 'bg-sky-600', track: 'bg-sky-100' },
    lavender: { bar: 'bg-purple-600', track: 'bg-purple-100' },
  };

  return (
    <div className="bg-gray-50/50 rounded-xl p-4 border border-[var(--border)]">
      <div className="flex items-center justify-between gap-2 mb-3">
        <span className="cc-eyebrow">{label}</span>
        <span className="text-[15px] font-semibold tabular-nums text-[var(--fg)]">{value}</span>
      </div>
      <div className={`w-full h-2 rounded-full overflow-hidden ${colors[color].track}`}>
        <div
          className={`h-full rounded-full transition-all duration-500 ${colors[color].bar}`}
          style={{ width: `${Math.min(100, Math.max(0, progress))}%` }}
        />
      </div>
    </div>
  );
}

function TrendIndicator({ trend }: { trend: 'improving' | 'stable' | 'declining' }) {
  const config = {
    improving: {
      color: 'text-green-600',
      label: 'Improving',
      icon: <TrendingUp size={14} aria-hidden />
    },
    stable: {
      color: 'text-[var(--fg-muted)]',
      label: 'Stable',
      icon: <Minus size={14} aria-hidden />
    },
    declining: {
      color: 'text-amber-600',
      label: 'Needs attention',
      icon: <TrendingDown size={14} aria-hidden />
    },
  };

  const { color, label, icon } = config[trend];

  return (
    <span className={`text-[13px] ${color} font-medium mt-1 flex items-center gap-1`}>
      {icon}
      {label}
    </span>
  );
}
