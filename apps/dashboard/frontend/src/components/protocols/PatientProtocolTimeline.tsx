import React, { useState, useEffect } from 'react';
import {
    getPatientProtocols,
    getProtocolTimeline,
    getTouchpointDetails,
    getProtocolTemplates,
    assignProtocolToPatient,
    type PatientProtocol,
    type TimelineResponse,
    type TouchpointDetails,
    type InteractionSeverity,
    type ProtocolTemplate
} from '../../api';
import ConversationScorecard from '../ConversationScorecard';
import { toast } from 'sonner';
import { Plus, Layout, Calendar, ChevronDown, Loader2, MessageSquare, Phone, Route } from 'lucide-react';

interface PatientProtocolTimelineProps {
    patientId: string;
}

export default function PatientProtocolTimeline({ patientId }: PatientProtocolTimelineProps) {
    const [protocols, setProtocols] = useState<PatientProtocol[]>([]);
    const [templates, setTemplates] = useState<{ presets: ProtocolTemplate[], custom: ProtocolTemplate[] } | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [expandedProtocolId, setExpandedProtocolId] = useState<string | null>(null);
    const [showAssignUI, setShowAssignUI] = useState(false);
    const [assigning, setAssigning] = useState<string | null>(null);

    useEffect(() => {
        loadProtocols();
    }, [patientId]);

    async function loadProtocols() {
        try {
            setLoading(true);
            setError(null);
            const data = await getPatientProtocols(patientId);
            setProtocols(data);
            if (data.length > 0) {
                setExpandedProtocolId(data[0].id);
            } else {
                // If no protocols, pre-load templates for assignment
                const templateData = await getProtocolTemplates();
                setTemplates(templateData);
            }
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to load protocols');
        } finally {
            setLoading(false);
        }
    }

    async function handleAssign(templateId: string) {
        try {
            setAssigning(templateId);
            await assignProtocolToPatient(patientId, {
                templateId,
                executeImmediately: true,
                anchorType: 'immediate'
            });
            toast.success('Protocol assigned successfully');
            setShowAssignUI(false);
            loadProtocols();
        } catch (err) {
            toast.error('Failed to assign protocol');
            console.error(err);
        } finally {
            setAssigning(null);
        }
    }

    if (loading) {
        return (
            <div className="space-y-4" role="status" aria-label="Loading protocols">
                {[1, 2].map(i => (
                    <div key={i} className="animate-pulse bg-gray-100 h-24 rounded-xl"></div>
                ))}
            </div>
        );
    }

    if (error) {
        return (
            <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700" role="alert">
                {error}
            </div>
        );
    }

    if (protocols.length === 0) {
        return (
            <div className="p-8 text-center bg-white rounded-[18px] border border-dashed border-gray-300">
                {!showAssignUI ? (
                    <div className="flex flex-col items-center">
                        <div className="bg-sky-100 p-3.5 rounded-2xl mb-4">
                            <Layout className="h-7 w-7 text-sky-600" aria-hidden />
                        </div>
                        <h3 className="text-base font-semibold text-gray-900 mb-1">No Active Protocol</h3>
                        <p className="text-sm text-gray-600 max-w-xs mx-auto mb-6">
                            This patient doesn't have an active care journey assigned yet.
                        </p>
                        <button
                            onClick={() => setShowAssignUI(true)}
                            type="button"
                            className="min-h-[40px] bg-[#1f2b37] text-white px-5 rounded-xl text-sm font-semibold hover:bg-[#2a3a4a] transition-colors flex items-center gap-2"
                        >
                            <Plus className="h-4 w-4" aria-hidden />
                            Assign Protocol
                        </button>
                    </div>
                ) : (
                    <div className="text-left">
                        <div className="flex items-center justify-between gap-3 mb-4">
                            <h3 className="text-base font-semibold text-gray-900">Choose a Protocol</h3>
                            <button
                                type="button"
                                onClick={() => setShowAssignUI(false)}
                                className="min-h-[40px] rounded-xl px-3 text-sm font-semibold text-gray-600 hover:bg-gray-50 hover:text-gray-900"
                            >
                                Cancel
                            </button>
                        </div>
                        <div className="grid grid-cols-1 gap-3">
                            {templates?.presets.map(template => (
                                <button
                                    key={template.id}
                                    disabled={!!assigning}
                                    onClick={() => handleAssign(template.id)}
                                    type="button"
                                    className="flex items-center justify-between gap-3 p-4 bg-white border border-gray-200 rounded-xl hover:border-sky-600 hover:bg-sky-50 transition-colors group text-left disabled:cursor-not-allowed disabled:opacity-60"
                                >
                                    <div className="flex min-w-0 items-center gap-4">
                                        <div className="shrink-0 bg-sky-100 p-2.5 rounded-xl text-sky-600">
                                            <Calendar className="h-5 w-5" aria-hidden />
                                        </div>
                                        <div className="min-w-0">
                                            <h4 className="text-[15px] font-semibold text-gray-900 leading-tight">{template.name}</h4>
                                            <p className="text-[13px] text-gray-600 mt-0.5 line-clamp-1">{template.description}</p>
                                        </div>
                                    </div>
                                    {assigning === template.id ? (
                                        <Loader2 className="h-4 w-4 shrink-0 animate-spin text-sky-600" aria-hidden />
                                    ) : (
                                        <Plus className="h-5 w-5 shrink-0 text-gray-400 group-hover:text-sky-600" aria-hidden />
                                    )}
                                </button>
                            ))}
                        </div>
                    </div>
                )}
            </div>
        );
    }

    return (
        <div className="flex flex-col gap-4">
            {protocols.map((protocol) => (
                <ProtocolAccordionItem
                    key={protocol.id}
                    protocol={protocol}
                    isExpanded={expandedProtocolId === protocol.id}
                    onToggle={() => setExpandedProtocolId(expandedProtocolId === protocol.id ? null : protocol.id)}
                />
            ))}
        </div>
    );
}

function ProtocolAccordionItem({
    protocol,
    isExpanded,
    onToggle
}: {
    protocol: PatientProtocol;
    isExpanded: boolean;
    onToggle: () => void;
}) {
    const [timeline, setTimeline] = useState<TimelineResponse | null>(null);
    const [loading, setLoading] = useState(false);

    useEffect(() => {
        if (isExpanded && !timeline) {
            loadTimeline();
        }
    }, [isExpanded]);

    async function loadTimeline() {
        try {
            setLoading(true);
            const data = await getProtocolTimeline(protocol.id);
            setTimeline(data);
        } catch (err) {
            console.error('Failed to load timeline:', err);
        } finally {
            setLoading(false);
        }
    }

    const statusTone = PROTOCOL_STATUS_TONE[protocol.status] || PROTOCOL_STATUS_TONE.cancelled;

    return (
        <div className="overflow-hidden rounded-[18px] border border-[var(--border)] bg-white">
            <button
                type="button"
                onClick={onToggle}
                aria-expanded={isExpanded}
                className="w-full min-h-[64px] px-5 py-4 flex items-center justify-between gap-3 hover:bg-sky-50/60 transition-colors"
            >
                <div className="flex min-w-0 items-center gap-3">
                    <div className={`shrink-0 p-2.5 rounded-xl ${protocol.status === 'active' ? 'bg-sky-100 text-sky-600' : 'bg-gray-100 text-gray-600'}`}>
                        <Route className="w-5 h-5" aria-hidden />
                    </div>
                    <div className="min-w-0 text-left">
                        <h4 className="truncate text-[15px] font-semibold text-[var(--fg)]">{protocol.template?.name || 'Protocol'}</h4>
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-1">
                            <span className={`rounded-full px-2.5 py-0.5 text-xs font-semibold capitalize ${statusTone}`}>
                                {protocol.status}
                            </span>
                            {protocol.stats && (
                                <span className="text-[13px] tabular-nums text-[var(--fg-muted)]">
                                    {protocol.stats.completed} / {protocol.stats.total} touchpoints
                                </span>
                            )}
                        </div>
                    </div>
                </div>
                <ChevronDown
                    className={`w-5 h-5 shrink-0 text-gray-500 transition-transform ${isExpanded ? 'rotate-180' : ''}`}
                    aria-hidden
                />
            </button>

            {isExpanded && (
                <div className="px-5 pb-6 border-t border-[var(--border)] bg-gray-50/40">
                    {loading ? (
                        <div className="py-8 flex justify-center" role="status" aria-label="Loading timeline">
                            <div className="animate-spin rounded-full h-6 w-6 border-[3px] border-gray-200 border-t-[var(--brand-primary)]"></div>
                        </div>
                    ) : timeline ? (
                        <div className="mt-5 space-y-6">
                            {/* Stats Summary */}
                            <div className="grid grid-cols-3 gap-3">
                                <div className="bg-white p-3 rounded-xl border border-[var(--border)]">
                                    <div className="text-xs font-semibold uppercase tracking-wide text-[var(--fg-muted)]">Completion</div>
                                    <div className="mt-1 text-lg font-semibold tabular-nums text-[var(--fg)]">{Math.round(timeline.stats.completionRate)}%</div>
                                </div>
                                <div className="bg-white p-3 rounded-xl border border-[var(--border)]">
                                    <div className="text-xs font-semibold uppercase tracking-wide text-[var(--fg-muted)]">Avg Score</div>
                                    <div className="mt-1 text-lg font-semibold tabular-nums text-[var(--fg)]">{timeline.stats.scoring.averageOverallScore.toFixed(0)}</div>
                                </div>
                                <div className="bg-white p-3 rounded-xl border border-[var(--border)]">
                                    <div className="text-xs font-semibold uppercase tracking-wide text-[var(--fg-muted)]">Trend</div>
                                    <div className="mt-1 text-lg font-semibold text-[var(--fg)] capitalize">{timeline.trends.riskTrend}</div>
                                </div>
                            </div>

                            {/* Timeline: day marker column + touchpoint cards */}
                            <ol className="relative space-y-3">
                                <div className="absolute left-[27px] top-3 bottom-3 w-px bg-gray-200" aria-hidden></div>
                                {timeline.timeline.map((tp) => (
                                    <TouchpointItem key={tp.id} touchpoint={tp} />
                                ))}
                            </ol>
                        </div>
                    ) : (
                        <p className="mt-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700" role="alert">
                            Failed to load timeline details.
                        </p>
                    )}
                </div>
            )}
        </div>
    );
}

/** Journey status pill: active Sky, paused Sand, completed Sage, cancelled neutral. */
const PROTOCOL_STATUS_TONE: Record<string, string> = {
    active: 'bg-sky-100 text-sky-700',
    paused: 'bg-amber-100 text-amber-700',
    completed: 'bg-green-100 text-green-700',
    cancelled: 'bg-gray-100 text-gray-600',
};

/** Touchpoint status pill: completed Sage, scheduled Sky, skipped/missed Coral, cancelled neutral. */
const TOUCHPOINT_STATUS: Record<string, { label: string; tone: string }> = {
    completed: { label: 'Completed', tone: 'bg-green-100 text-green-700' },
    pending: { label: 'Scheduled', tone: 'bg-sky-100 text-sky-700' },
    skipped: { label: 'Skipped', tone: 'bg-red-100 text-red-700' },
    missed: { label: 'Missed', tone: 'bg-red-100 text-red-700' },
    cancelled: { label: 'Cancelled', tone: 'bg-gray-100 text-gray-600' },
};

function TouchpointItem({ touchpoint }: { touchpoint: any }) {
    const [isExpanded, setIsExpanded] = useState(false);
    const [details, setDetails] = useState<TouchpointDetails | null>(null);
    const [loading, setLoading] = useState(false);

    const isCompleted = touchpoint.status === 'completed';
    const severity = touchpoint.checklist?.severity as InteractionSeverity | undefined;

    async function loadDetails() {
        if (isExpanded || !touchpoint.id) {
            setIsExpanded(!isExpanded);
            return;
        }

        try {
            setLoading(true);
            const data = await getTouchpointDetails(touchpoint.id);
            setDetails(data);
            setIsExpanded(true);
        } catch (err) {
            console.error('Failed to load touchpoint details:', err);
        } finally {
            setLoading(false);
        }
    }

    const status = TOUCHPOINT_STATUS[touchpoint.status] || { label: touchpoint.status || 'Unknown', tone: 'bg-gray-100 text-gray-600' };
    const severityTone = severity === 'red'
        ? { label: 'High', tone: 'bg-red-100 text-red-700' }
        : severity === 'yellow'
            ? { label: 'Watch', tone: 'bg-amber-100 text-amber-700' }
            : severity === 'green'
                ? { label: 'Stable', tone: 'bg-green-100 text-green-700' }
                : null;
    const ChannelIcon = touchpoint.channel === 'sms' ? MessageSquare : Phone;
    const when = touchpoint.executedAt || touchpoint.scheduledAt;

    return (
        <li className="relative flex items-start gap-3">
            {/* Day marker */}
            <div
                className={`relative z-[1] flex h-14 w-14 shrink-0 flex-col items-center justify-center rounded-xl border bg-white ${isCompleted ? 'border-green-200' : 'border-[var(--border)]'}`}
            >
                <span className="text-[12px] font-semibold uppercase leading-none tracking-wide text-[var(--fg-muted)]">Day</span>
                <span className="mt-1 text-base font-semibold leading-none tabular-nums text-[var(--fg)]">
                    {touchpoint.dayOffset ?? '–'}
                </span>
            </div>
            <div
                className="min-w-0 flex-1 bg-white rounded-xl border border-[var(--border)] p-4 cursor-pointer hover:border-sky-300 hover:bg-sky-50/40 transition-colors"
                onClick={loadDetails}
                role="button"
                tabIndex={0}
                aria-expanded={isExpanded}
                onKeyDown={(e) => {
                    if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                        e.preventDefault();
                        void loadDetails();
                    }
                }}
            >
                <div className="flex items-center justify-between gap-3">
                    <div className="flex min-w-0 items-center gap-2.5">
                        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-sky-100 text-sky-600">
                            <ChannelIcon className="h-4 w-4" aria-hidden />
                        </span>
                        <div className="min-w-0">
                            <p className="truncate text-sm font-semibold text-[var(--fg)] capitalize">
                                {touchpoint.purpose?.replace(/_/g, ' ') || 'Touchpoint'}
                            </p>
                            {when && (
                                <p className="text-[13px] tabular-nums text-[var(--fg-muted)]">
                                    {new Date(when).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}
                                </p>
                            )}
                        </div>
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
                        {isCompleted && severityTone && (
                            <span className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${severityTone.tone}`}>
                                {severityTone.label}
                            </span>
                        )}
                        <span className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${status.tone}`}>
                            {status.label}
                        </span>
                        {touchpoint.checklist?.overallScore && (
                            <span
                                className={`rounded-full px-2.5 py-0.5 text-xs font-semibold tabular-nums ${touchpoint.checklist.overallScore >= 80 ? 'bg-green-100 text-green-700' : 'bg-gray-100 text-gray-700'}`}
                                title="Overall score"
                            >
                                {Math.round(touchpoint.checklist.overallScore)}
                            </span>
                        )}
                        <ChevronDown className={`h-4 w-4 text-gray-500 transition-transform ${isExpanded ? 'rotate-180' : ''}`} aria-hidden />
                    </div>
                </div>

                {isExpanded && (
                    <div className="mt-4 pt-4 border-t border-[var(--border)] animate-in fade-in slide-in-from-top-1">
                        {loading ? (
                            <div className="flex justify-center py-2">
                                <Loader2 className="h-4 w-4 animate-spin text-sky-600" aria-hidden />
                            </div>
                        ) : details ? (
                            <div className="space-y-3">
                                {touchpoint.checklist?.summary && (
                                    <p className="text-sm text-[var(--fg)] leading-6 bg-sky-50 p-3 rounded-[10px] break-words">
                                        {touchpoint.checklist.summary}
                                    </p>
                                )}

                                {details.transcript && details.transcript.messages.length > 0 && (
                                    <div className="space-y-1.5">
                                        <p className="text-xs font-semibold tracking-wide text-[var(--fg-muted)] uppercase">Recent interaction</p>
                                        <div className="bg-gray-50 p-3 rounded-[10px] max-h-44 overflow-y-auto">
                                            {details.transcript.messages.slice(-4).map((msg, i) => (
                                                <div key={i} className="text-[13px] leading-5 mb-1.5 break-words">
                                                    <span className="font-semibold text-gray-600 mr-1">{msg.role === 'assistant' ? 'Heather' : 'Patient'}:</span>
                                                    <span className="text-gray-700">{msg.content}</span>
                                                </div>
                                            ))}
                                        </div>
                                        {details.checklist?.id && (
                                            <a
                                                href={`/interaction/${details.checklist.id}/summary`}
                                                className="text-[13px] text-sky-600 font-semibold hover:underline block pt-1"
                                                onClick={(e) => {
                                                    e.preventDefault();
                                                    window.history.pushState({}, '', `/interaction/${details.checklist!.id}/summary`);
                                                    window.dispatchEvent(new PopStateEvent('popstate'));
                                                }}
                                            >
                                                View Full Transcription & Analysis →
                                            </a>
                                        )}
                                    </div>
                                )}

                                {details.checklist?.id && (
                                    <div className="pt-3 border-t border-[var(--border)]">
                                        <ConversationScorecard checklistId={details.checklist.id} />
                                    </div>
                                )}
                            </div>
                        ) : (
                            <p className="text-[13px] text-gray-600">Details not available.</p>
                        )}
                    </div>
                )}
            </div>
        </li>
    );
}
