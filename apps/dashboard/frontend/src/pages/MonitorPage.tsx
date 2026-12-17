/**
 * Monitor Page Component
 * Consolidated view for Calendar, Protocols, and Scheduler
 * Sub-tabs: Upcoming, Timeline, History, Protocols
 * 
 * Features:
 * - Review and edit upcoming engagements
 * - Timeline view of patient interactions
 * - Past engagement monitoring with transcripts/outcomes
 * - Protocol template management
 */

import { useState, useEffect, useMemo } from 'react';
import { api, type Patient } from '../api';
import {
    getProtocolTemplates,
    deleteProtocolTemplate,
    type ProtocolTemplate,
} from '../api';

type SubTab = 'upcoming' | 'timeline' | 'history' | 'protocols';

type DashboardMetrics = {
    totalVoiceMinutes: number;
    totalOutboundMessages: number;
    escalationsNeedingReview: number;
};

const AVG_CONVERSATION_TIME_MINUTES = 18;

interface Visit {
    id: string;
    patientId: string;
    patientName: string;
    patientPhone: string;
    location: string;
    date: Date;
    dayOfWeek: string;
    time: string;
    visitType: string;
}

interface ScheduledEngagement {
    id: string;
    patientId: string;
    patientName: string;
    patientPhone: string;
    type: 'call' | 'sms';
    scheduledAt: Date;
    status: 'pending' | 'completed' | 'skipped' | 'cancelled';
    campaignName?: string;
    outcome?: string;
}

interface ConversationSummary {
    id: string;
    patientId: string;
    patientName: string;
    startedAt: Date;
    channel: string;
    messageCount: number;
    outcome?: string;
    score?: number;
}

const LOCATIONS = ['The Bronx', 'Manhattan', 'Brooklyn', 'Queens'];
const LOCATION_DAYS: Record<string, string[]> = {
    'The Bronx': ['Monday', 'Wednesday'],
    'Manhattan': ['Monday', 'Wednesday'],
    'Brooklyn': ['Tuesday', 'Thursday'],
    'Queens': ['Tuesday', 'Thursday'],
};

const OUTCOME_PRESETS = [
    'Stable - No Action Required',
    'Follow-up Needed',
    'Medication Adjustment Required',
    'Escalate to Care Manager',
    'Schedule Appointment',
    'Patient Declined Service',
];

export default function MonitorPage() {
    const [activeTab, setActiveTab] = useState<SubTab>('upcoming');
    const [patients, setPatients] = useState<Patient[]>([]);
    const [loading, setLoading] = useState(true);
    const [visits, setVisits] = useState<Visit[]>([]);
    const [engagements, setEngagements] = useState<ScheduledEngagement[]>([]);
    const [conversations, setConversations] = useState<ConversationSummary[]>([]);
    const [templates, setTemplates] = useState<ProtocolTemplate[]>([]);
    const [selectedOutcome, setSelectedOutcome] = useState<Record<string, string>>({});
    const [metrics, setMetrics] = useState<DashboardMetrics | null>(null);
    const [expandedConversation, setExpandedConversation] = useState<string | null>(null);
    const [editingItem, setEditingItem] = useState<{
        id: string;
        type: 'visit' | 'engagement';
        patientId: string;
        patientName: string;
        patientPhone: string;
        date: Date;
        time: string;
        detail: string;
    } | null>(null);
    const [editForm, setEditForm] = useState({
        date: '',
        time: '',
        detail: '',
    });

    useEffect(() => {
        loadData();
    }, []);

    const sortedPatients = useMemo(() => {
        const hashKey = (key: string): number => {
            let hash = 0;
            for (let i = 0; i < key.length; i += 1) {
                hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
            }
            return hash;
        };

        const getPriorityValue = (patient: Patient): number => {
            const key = patient.id || patient.phone || 'unknown';
            const h = hashKey(key);
            // Higher priority (A) = 0, Medium (B) = 1, Low (C) = 2
            return h % 3;
        };

        return [...patients].sort((a, b) => getPriorityValue(a) - getPriorityValue(b));
    }, [patients]);

    const loadData = async () => {
        try {
            setLoading(true);
            const [patientsData, templatesData, analyticsData] = await Promise.all([
                api.getPatients(),
                getProtocolTemplates(),
                api.getAnalytics(),
            ]);
            setPatients(patientsData);
            setTemplates([...templatesData.presets, ...templatesData.custom]);
            generateVisitsAndEngagements(patientsData);
            generateConversationHistory(patientsData);

            if (analyticsData) {
                const voiceMinutes = Math.round(
                    Number(
                        analyticsData.totalVoiceMinutes ??
                        ((analyticsData.totalDurationSec ?? analyticsData.totalCallDurationSec ?? 0) / 60)
                    )
                );
                setMetrics({
                    totalVoiceMinutes: Number.isFinite(voiceMinutes) ? voiceMinutes : 0,
                    totalOutboundMessages: Number(
                        analyticsData.totalOutboundMessages ??
                        analyticsData.messagesByDirection?.outbound ??
                        0
                    ),
                    escalationsNeedingReview: Number(
                        analyticsData.escalationsNeedingReview ??
                        analyticsData.escalationsByStatus?.unreviewed ??
                        0
                    ),
                });
            }
        } catch (err) {
            console.error('Failed to load data:', err);
        } finally {
            setLoading(false);
        }
    };

    const generateVisitsAndEngagements = (patients: Patient[]) => {
        const generatedVisits: Visit[] = [];
        const generatedEngagements: ScheduledEngagement[] = [];
        const today = new Date();
        const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

        let idx = 0;
        for (let week = 0; week < 4; week++) {
            for (let dayOffset = 0; dayOffset < 7; dayOffset++) {
                const date = new Date(today);
                date.setDate(date.getDate() + week * 7 + dayOffset);
                const dayOfWeek = dayNames[date.getDay()];

                Object.entries(LOCATION_DAYS).forEach(([location, days]) => {
                    if (days.includes(dayOfWeek) && idx < patients.length) {
                        const patient = patients[idx];
                        const hour = Math.floor(Math.random() * 5) + 9;
                        const minute = Math.floor(Math.random() * 60);

                        generatedVisits.push({
                            id: `visit-${idx}-${week}-${dayOffset}`,
                            patientId: patient.id,
                            patientName: `${patient.firstName || 'Patient'} ${patient.lastName || ''}`.trim(),
                            patientPhone: patient.phone,
                            location,
                            date: new Date(date),
                            dayOfWeek,
                            time: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
                            visitType: ['Check-up', 'Follow-up', 'Assessment'][idx % 3],
                        });

                        // Generate scheduled engagements (calls/SMS)
                        if (idx % 2 === 0) {
                            const engagementDate = new Date(date);
                            engagementDate.setHours(10, 0, 0, 0);
                            generatedEngagements.push({
                                id: `eng-${idx}-${week}`,
                                patientId: patient.id,
                                patientName: `${patient.firstName || 'Patient'} ${patient.lastName || ''}`.trim(),
                                patientPhone: patient.phone,
                                type: idx % 3 === 0 ? 'call' : 'sms',
                                scheduledAt: engagementDate,
                                status: 'pending',
                                campaignName: ['Daily Check-in', 'Medication Reminder', 'Follow-up'][idx % 3],
                            });
                        }

                        idx++;
                    }
                });
            }
        }

        setVisits(generatedVisits);
        setEngagements(generatedEngagements);
    };

    const generateConversationHistory = (patients: Patient[]) => {
        const history: ConversationSummary[] = [];
        const now = new Date();

        patients.slice(0, 10).forEach((patient, idx) => {
            const daysAgo = Math.floor(Math.random() * 14) + 1;
            const startedAt = new Date(now);
            startedAt.setDate(startedAt.getDate() - daysAgo);

            history.push({
                id: `conv-${patient.id}-${idx}`,
                patientId: patient.id,
                patientName: `${patient.firstName || 'Patient'} ${patient.lastName || ''}`.trim(),
                startedAt,
                channel: idx % 2 === 0 ? 'Voice Call' : 'SMS',
                messageCount: Math.floor(Math.random() * 15) + 3,
                outcome: idx % 3 === 0 ? OUTCOME_PRESETS[idx % OUTCOME_PRESETS.length] : undefined,
                score: idx % 4 === 0 ? Math.floor(Math.random() * 30) + 70 : undefined,
            });
        });

        setConversations(history.sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime()));
    };

    const upcomingItems = useMemo(() => {
        const now = new Date();
        const combined = [
            ...visits.filter((v) => v.date >= now).map((v) => ({
                type: 'visit' as const,
                id: v.id,
                patientId: v.patientId,
                patientName: v.patientName,
                patientPhone: v.patientPhone,
                date: v.date,
                detail: `${v.visitType} at ${v.location}`,
                time: v.time,
            })),
            ...engagements.filter((e) => e.status === 'pending').map((e) => ({
                type: 'engagement' as const,
                id: e.id,
                patientId: e.patientId,
                patientName: e.patientName,
                patientPhone: e.patientPhone,
                date: e.scheduledAt,
                detail: `${e.type === 'call' ? 'Voice Call' : 'SMS'} - ${e.campaignName || 'Outreach'}`,
                time: e.scheduledAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
            })),
        ];
        return combined.sort((a, b) => a.date.getTime() - b.date.getTime()).slice(0, 30);
    }, [visits, engagements]);

    const handleDeleteTemplate = async (id: string) => {
        try {
            await deleteProtocolTemplate(id);
            setTemplates((prev) => prev.filter((t) => t.id !== id));
        } catch (err) {
            console.error('Failed to delete template:', err);
        }
    };

    const handleUpdateOutcome = (conversationId: string, outcome: string) => {
        setSelectedOutcome((prev) => ({ ...prev, [conversationId]: outcome }));
        setConversations((prev) =>
            prev.map((c) => (c.id === conversationId ? { ...c, outcome } : c))
        );
    };

    const handleOpenEdit = (item: typeof editingItem) => {
        if (!item) return;
        setEditingItem(item);
        setEditForm({
            date: item.date.toISOString().split('T')[0],
            time: item.time,
            detail: item.detail,
        });
    };

    const handleSaveEdit = () => {
        if (!editingItem) return;

        const newDate = new Date(editForm.date);
        const [hours, minutes] = editForm.time.split(':').map(Number);
        newDate.setHours(hours, minutes, 0, 0);

        if (editingItem.type === 'visit') {
            setVisits((prev) =>
                prev.map((v) =>
                    v.id === editingItem.id
                        ? {
                            ...v,
                            date: newDate,
                            time: editForm.time,
                            visitType: editForm.detail.split(' at ')[0] || v.visitType,
                            location: editForm.detail.split(' at ')[1] || v.location,
                        }
                        : v
                )
            );
        } else {
            setEngagements((prev) =>
                prev.map((e) =>
                    e.id === editingItem.id
                        ? {
                            ...e,
                            scheduledAt: newDate,
                            campaignName: editForm.detail.split(' - ')[1] || e.campaignName,
                        }
                        : e
                )
            );
        }

        setEditingItem(null);
    };

    const handleCloseEdit = () => {
        setEditingItem(null);
    };

    const goToEscalations = () => {
        window.history.pushState({}, '', '/escalations');
        window.dispatchEvent(new PopStateEvent('popstate'));
    };

    const metricCards = metrics || {
        totalVoiceMinutes: 0,
        totalOutboundMessages: 0,
        escalationsNeedingReview: 0,
    };

    if (loading) {
        return (
            <div className="min-h-screen">
                <div className="max-w-7xl mx-auto px-6 py-12 flex flex-col items-center justify-center">
                    <div className="inline-block animate-spin rounded-full h-12 w-12 border-b-2 border-[var(--brand-primary)] mb-4" />
                    <p className="text-[var(--fg-muted)]">Loading monitor data...</p>
                </div>
            </div>
        );
    }

    return (
        <div className="min-h-screen">
            <div className="max-w-7xl mx-auto px-6 py-8">
                {/* Metrics boxes moved from Dashboard */}
                <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-8">
                    <div className="card p-5 flex flex-col items-center justify-center text-center gap-2 text-[rgba(17,17,17,1)]">
                        <div className="text-sm text-[var(--fg-muted)] w-[229px] leading-[23px] grid text-[20px]">
                            Average conversation time
                        </div>
                        <div className="text-3xl font-bold text-[var(--mc-blush)]">
                            {AVG_CONVERSATION_TIME_MINUTES} min
                        </div>
                    </div>
                    <div className="card p-5 flex flex-col items-center justify-center text-center gap-2 text-[rgba(17,17,17,1)]">
                        <div className="text-sm text-[var(--fg-muted)] w-[229px] leading-[23px] grid text-[20px]">
                            Messages sent
                        </div>
                        <div className="text-3xl font-bold text-[var(--mc-blush)]">
                            {metricCards.totalOutboundMessages.toLocaleString()}
                        </div>
                    </div>
                    <button
                        type="button"
                        onClick={goToEscalations}
                        className="card p-5 flex flex-col items-center justify-center text-center gap-2 text-[rgba(17,17,17,1)] hover:shadow-md transition-shadow"
                    >
                        <div className="text-sm text-[var(--fg-muted)] w-[229px] leading-[23px] grid text-[20px]">
                            Escalations to review
                        </div>
                        <div className="text-3xl font-bold text-[var(--mc-blush)]">
                            {metricCards.escalationsNeedingReview.toLocaleString()}
                        </div>
                    </button>
                </div>

                {/* Header */}
                <div className="mb-6">
                    <h1 className="text-2xl font-semibold text-[var(--fg)]">Monitor</h1>
                    <p className="text-sm text-[var(--fg-muted)]">
                        Track care journeys, review conversations, and manage protocols.
                    </p>
                </div>

                {/* Sub-tabs */}
                <div className="flex gap-4 mb-6 border-b border-[var(--border)]">
                    {[
                        { id: 'upcoming' as SubTab, label: 'Upcoming' },
                        { id: 'timeline' as SubTab, label: 'Timeline' },
                        { id: 'history' as SubTab, label: 'History' },
                        { id: 'protocols' as SubTab, label: 'Protocols' },
                    ].map((tab) => (
                        <button
                            key={tab.id}
                            className={`pb-3 px-1 text-sm font-medium transition-colors relative ${activeTab === tab.id
                                ? 'text-[#1A1922]'
                                : 'text-gray-500 hover:text-gray-700'
                                }`}
                            onClick={() => setActiveTab(tab.id)}
                        >
                            {tab.label}
                            {activeTab === tab.id && (
                                <span className="absolute bottom-0 left-0 right-0 h-0.5 bg-[#AFCFF1]" />
                            )}
                        </button>
                    ))}
                </div>

                {/* Upcoming Tab */}
                {activeTab === 'upcoming' && (
                    <div className="card overflow-hidden">
                        <div className="p-4 border-b border-[var(--border)] bg-[var(--bg-elevated)]">
                            <h3 className="font-semibold text-[var(--fg)]">
                                Upcoming Care Journeys & Visits ({upcomingItems.length})
                            </h3>
                            <p className="text-xs text-[var(--fg-muted)]">
                                Review and edit scheduled interactions
                            </p>
                        </div>
                        <div className="overflow-x-auto">
                            <table className="min-w-full">
                                <thead className="bg-gray-50">
                                    <tr>
                                        <th className="px-6 py-3 text-left text-xs font-medium text-[var(--fg)] uppercase">Date</th>
                                        <th className="px-6 py-3 text-left text-xs font-medium text-[var(--fg)] uppercase">Time</th>
                                        <th className="px-6 py-3 text-left text-xs font-medium text-[var(--fg)] uppercase">Patient</th>
                                        <th className="px-6 py-3 text-left text-xs font-medium text-[var(--fg)] uppercase">Type</th>
                                        <th className="px-6 py-3 text-left text-xs font-medium text-[var(--fg)] uppercase">Details</th>
                                        <th className="px-6 py-3 text-right text-xs font-medium text-[var(--fg)] uppercase">Actions</th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-[var(--border)] bg-white">
                                    {upcomingItems.length === 0 ? (
                                        <tr>
                                            <td colSpan={6} className="px-6 py-8 text-center text-[var(--fg-muted)]">
                                                No upcoming care journeys scheduled.
                                            </td>
                                        </tr>
                                    ) : (
                                        upcomingItems.map((item) => (
                                            <tr key={item.id} className="hover:bg-gray-50 transition-colors">
                                                <td className="px-6 py-4 text-sm text-[var(--fg)]">
                                                    {item.date.toLocaleDateString()}
                                                </td>
                                                <td className="px-6 py-4 text-sm text-[var(--fg-muted)]">{item.time}</td>
                                                <td className="px-6 py-4">
                                                    <div className="text-sm font-medium text-[var(--fg)]">{item.patientName}</div>
                                                    <div className="text-xs text-[var(--fg-muted)]">{item.patientPhone}</div>
                                                </td>
                                                <td className="px-6 py-4">
                                                    <span
                                                        className={`px-2 py-1 rounded text-xs font-medium ${item.type === 'visit'
                                                            ? 'bg-[#AFCFF1]/20 text-[#5b9bd5]'
                                                            : 'bg-[#BBBAD9]/20 text-[#8584b8]'
                                                            }`}
                                                    >
                                                        {item.type === 'visit' ? 'Visit' : 'Engagement'}
                                                    </span>
                                                </td>
                                                <td className="px-6 py-4 text-sm text-[var(--fg)]">{item.detail}</td>
                                                <td className="px-6 py-4 text-right">
                                                    <div className="flex gap-2 justify-end">
                                                        <button
                                                            className="px-3 py-1.5 text-sm font-medium bg-[#AFCFF1] text-white rounded-lg hover:bg-[#93bfd9] transition-colors"
                                                            onClick={() => window.history.pushState({}, '', `/patient/${item.patientId}`)}
                                                        >
                                                            View
                                                        </button>
                                                        <button
                                                            className="px-3 py-1.5 text-sm font-medium bg-[#BBBAD9] text-white rounded-lg hover:bg-[#a5a4c4] transition-colors"
                                                            onClick={() => handleOpenEdit(item)}
                                                        >
                                                            Edit
                                                        </button>
                                                    </div>
                                                </td>
                                            </tr>
                                        ))
                                    )}
                                </tbody>
                            </table>
                        </div>
                    </div>
                )}

                {/* Timeline Tab */}
                {activeTab === 'timeline' && (
                    <div className="card p-6">
                        <h3 className="font-semibold text-[var(--fg)] mb-4">Patient Interaction Timeline</h3>
                        <div className="space-y-4">
                            {sortedPatients.slice(0, 8).map((patient) => {
                                const patientVisits = visits.filter((v) => v.patientId === patient.id);
                                const patientEngagements = engagements.filter((e) => e.patientId === patient.id);
                                const displayName = `${patient.firstName || ''} ${patient.lastName || ''}`.trim() || 'Unknown';

                                return (
                                    <div key={patient.id} className="border border-[var(--border)] rounded-lg p-4">
                                        <div className="flex items-center justify-between mb-3">
                                            <div>
                                                <div className="font-medium text-[var(--fg)]">{displayName}</div>
                                                <div className="text-xs text-[var(--fg-muted)]">{patient.phone}</div>
                                            </div>
                                            <div className="text-xs text-[var(--fg-muted)]">
                                                {patientVisits.length + patientEngagements.length} scheduled
                                            </div>
                                        </div>
                                        <div className="flex gap-2 overflow-x-auto pb-2">
                                            {[...patientVisits.map((v) => ({ ...v, itemType: 'visit' })),
                                            ...patientEngagements.map((e) => ({
                                                ...e,
                                                date: e.scheduledAt,
                                                itemType: 'engagement'
                                            }))]
                                                .sort((a, b) => a.date.getTime() - b.date.getTime())
                                                .slice(0, 6)
                                                .map((item, idx) => (
                                                    <div
                                                        key={item.id}
                                                        className={`flex-shrink-0 px-3 py-2 rounded-lg text-xs ${item.itemType === 'visit'
                                                            ? 'bg-[#AFCFF1]/20 text-[#5b9bd5]'
                                                            : 'bg-[#BBBAD9]/20 text-[#8584b8]'
                                                            }`}
                                                    >
                                                        <div className="font-medium">
                                                            {item.date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}
                                                        </div>
                                                        <div className="opacity-75">
                                                            {item.itemType === 'visit' ? 'Visit' : (item as ScheduledEngagement).type}
                                                        </div>
                                                    </div>
                                                ))}
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    </div>
                )}

                {/* History Tab */}
                {activeTab === 'history' && (
                    <div className="space-y-4">
                        <div className="card p-4 bg-[var(--bg-elevated)]">
                            <h3 className="font-semibold text-[var(--fg)]">
                                Conversation History & Outcomes
                            </h3>
                            <p className="text-xs text-[var(--fg-muted)]">
                                Review past care journeys, transcripts, and set outcomes
                            </p>
                        </div>

                        {conversations.map((conv) => (
                            <div key={conv.id} className="card overflow-hidden">
                                <div
                                    className="p-4 cursor-pointer hover:bg-gray-50 transition-colors"
                                    onClick={() =>
                                        setExpandedConversation(expandedConversation === conv.id ? null : conv.id)
                                    }
                                >
                                    <div className="flex items-center justify-between">
                                        <div className="flex items-center gap-4">
                                            <div>
                                                <div className="font-medium text-[var(--fg)]">{conv.patientName}</div>
                                                <div className="text-xs text-[var(--fg-muted)]">
                                                    {conv.startedAt.toLocaleString()} • {conv.channel} • {conv.messageCount} messages
                                                </div>
                                            </div>
                                        </div>
                                        <div className="flex items-center gap-3">
                                            {conv.score !== undefined && (
                                                <span
                                                    className={`px-2 py-1 rounded text-xs font-medium ${conv.score >= 80
                                                        ? 'bg-green-100 text-green-700'
                                                        : conv.score >= 60
                                                            ? 'bg-yellow-100 text-yellow-700'
                                                            : 'bg-red-100 text-red-700'
                                                        }`}
                                                >
                                                    Score: {conv.score}%
                                                </span>
                                            )}
                                            {conv.outcome && (
                                                <span className="px-2 py-1 rounded text-xs bg-gray-100 text-[var(--fg)]">
                                                    {conv.outcome}
                                                </span>
                                            )}
                                            <span className="text-[var(--fg-muted)]">
                                                {expandedConversation === conv.id ? '▴' : '▾'}
                                            </span>
                                        </div>
                                    </div>
                                </div>

                                {expandedConversation === conv.id && (
                                    <div className="border-t border-[var(--border)] p-4 bg-gray-50">
                                        <div className="grid md:grid-cols-2 gap-4">
                                            {/* Outcome Selector */}
                                            <div>
                                                <label className="text-xs font-medium text-[var(--fg-muted)] mb-2 block">
                                                    Set Outcome
                                                </label>
                                                <select
                                                    className="w-full px-3 py-2 border border-[var(--border)] rounded-lg text-sm"
                                                    value={selectedOutcome[conv.id] || conv.outcome || ''}
                                                    onChange={(e) => handleUpdateOutcome(conv.id, e.target.value)}
                                                >
                                                    <option value="">Select outcome...</option>
                                                    {OUTCOME_PRESETS.map((outcome) => (
                                                        <option key={outcome} value={outcome}>
                                                            {outcome}
                                                        </option>
                                                    ))}
                                                </select>
                                            </div>

                                            {/* Actions */}
                                            <div>
                                                <label className="text-xs font-medium text-[var(--fg-muted)] mb-2 block">
                                                    Actions
                                                </label>
                                                <div className="flex gap-2">
                                                    <button
                                                        className="px-3 py-2 text-sm bg-[#AFCFF1] text-white rounded-lg hover:bg-[#93bfd9] transition-colors"
                                                        onClick={() =>
                                                            window.history.pushState({}, '', `/patient/${conv.patientId}`)
                                                        }
                                                    >
                                                        View Transcript
                                                    </button>
                                                    <button className="px-3 py-2 text-sm border border-[var(--border)] rounded-lg hover:bg-white transition-colors">
                                                        Add Note
                                                    </button>
                                                </div>
                                            </div>
                                        </div>

                                        {/* Summary placeholder */}
                                        <div className="mt-4 p-3 bg-white rounded-lg border border-[var(--border)]">
                                            <div className="text-xs font-medium text-[var(--fg-muted)] mb-1">
                                                Conversation Summary
                                            </div>
                                            <p className="text-sm text-[var(--fg)]">
                                                Patient engaged in {conv.channel.toLowerCase()} communication.
                                                {conv.messageCount} messages exchanged.
                                                {conv.outcome
                                                    ? ` Outcome: ${conv.outcome}.`
                                                    : ' Awaiting outcome classification.'}
                                            </p>
                                        </div>
                                    </div>
                                )}
                            </div>
                        ))}
                    </div>
                )}

                {/* Protocols Tab */}
                {activeTab === 'protocols' && (
                    <div className="space-y-6">
                        <div className="card overflow-hidden">
                            <div className="p-4 border-b border-[var(--border)] bg-[var(--bg-elevated)]">
                                <h3 className="font-semibold text-[var(--fg)]">Protocol Templates</h3>
                                <p className="text-xs text-[var(--fg-muted)]">
                                    Manage care journey protocol templates
                                </p>
                            </div>
                            <div className="divide-y divide-[var(--border)]">
                                {templates.length === 0 ? (
                                    <div className="p-8 text-center text-[var(--fg-muted)]">
                                        No protocol templates found.
                                    </div>
                                ) : (
                                    templates.map((template) => (
                                        <div
                                            key={template.id}
                                            className="p-4 hover:bg-gray-50 transition-colors flex items-center justify-between"
                                        >
                                            <div>
                                                <div className="font-medium text-[var(--fg)]">{template.name}</div>
                                                <div className="text-xs text-[var(--fg-muted)]">
                                                    {template.description}
                                                </div>
                                                <div className="flex gap-2 mt-2">
                                                    {template.touchpoints?.slice(0, 3).map((tp, idx: number) => (
                                                        <span
                                                            key={idx}
                                                            className={`px-2 py-1 rounded text-xs ${tp.channel === 'call'
                                                                ? 'bg-[#AFCFF1]/20 text-[#5b9bd5]'
                                                                : 'bg-[#BBBAD9]/20 text-[#8584b8]'
                                                                }`}
                                                        >
                                                            {tp.channel}
                                                        </span>
                                                    ))}
                                                    {(template.touchpoints?.length || 0) > 3 && (
                                                        <span className="text-xs text-[var(--fg-muted)]">
                                                            +{(template.touchpoints?.length || 0) - 3} more
                                                        </span>
                                                    )}
                                                </div>
                                            </div>
                                            <div className="flex gap-2">
                                                <button className="text-sm text-[var(--brand-primary)] hover:underline">
                                                    Edit
                                                </button>
                                                <button
                                                    className="text-sm text-red-500 hover:underline"
                                                    onClick={() => template.id && handleDeleteTemplate(template.id)}
                                                >
                                                    Delete
                                                </button>
                                            </div>
                                        </div>
                                    ))
                                )}
                            </div>
                        </div>

                        {/* Success Metrics Section */}
                        <div className="card p-8 bg-gradient-to-br from-white to-[#AFCFF1]/5 border border-[#AFCFF1]/20">
                            <h2 className="text-2xl font-bold text-[var(--fg)] mb-6 flex items-center gap-2">
                                <span className="w-8 h-8 rounded-lg bg-[#AFCFF1]/20 flex items-center justify-center text-[#5b9bd5]">📈</span>
                                Success Metrics to Measure
                            </h2>
                            <div className="grid md:grid-cols-2 gap-8">
                                <div className="space-y-4">
                                    <h3 className="text-lg font-semibold text-[#5b9bd5] flex items-center gap-2">
                                        <div className="w-1.5 h-6 bg-[#AFCFF1] rounded-full" />
                                        Operational Metrics
                                    </h3>
                                    <ul className="space-y-3">
                                        {[
                                            "Number of phone calls made per day and their length",
                                            "Number of successful patient contacts vs messages left",
                                            "Number of referrals that convert to actual CTP visits",
                                            "Time between patient interactions and frequency of engagement"
                                        ].map((metric, idx) => (
                                            <li key={idx} className="flex items-start gap-3 text-sm text-[var(--fg)]">
                                                <span className="text-[#AFCFF1] mt-1">•</span>
                                                {metric}
                                            </li>
                                        ))}
                                    </ul>
                                </div>
                                <div className="space-y-4">
                                    <h3 className="text-lg font-semibold text-[#8584b8] flex items-center gap-2">
                                        <div className="w-1.5 h-6 bg-[#BBBAD9] rounded-full" />
                                        Clinical Outcomes
                                    </h3>
                                    <ul className="space-y-3">
                                        {[
                                            "Patient education levels (could use validated questionnaires pre/post)",
                                            "Healthcare utilization rates (challenging with only 2% baseline ER visits)",
                                            "Number and appropriateness of escalations. Key balancing measure is ensuring escalations aren't too sensitive",
                                            "Red flag identification frequency"
                                        ].map((metric, idx) => (
                                            <li key={idx} className="flex items-start gap-3 text-sm text-[var(--fg)]">
                                                <span className="text-[#BBBAD9] mt-1">•</span>
                                                {metric}
                                            </li>
                                        ))}
                                    </ul>
                                </div>
                            </div>
                        </div>
                    </div>
                )}
            </div>

            {/* Edit Modal */}
            {editingItem && (
                <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
                    <div className="bg-white rounded-xl shadow-xl max-w-md w-full mx-4 overflow-hidden">
                        <div className="p-6 border-b border-[var(--border)]">
                            <h3 className="text-lg font-semibold text-[var(--fg)]">
                                Edit {editingItem.type === 'visit' ? 'Visit' : 'Engagement'}
                            </h3>
                            <p className="text-sm text-[var(--fg-muted)]">
                                {editingItem.patientName}
                            </p>
                        </div>
                        <div className="p-6 space-y-4">
                            <div>
                                <label className="block text-sm font-medium text-[var(--fg)] mb-1">
                                    Date
                                </label>
                                <input
                                    type="date"
                                    value={editForm.date}
                                    onChange={(e) => setEditForm({ ...editForm, date: e.target.value })}
                                    className="w-full px-3 py-2 border border-[var(--border)] rounded-lg focus:ring-2 focus:ring-[#A7CFF2] focus:border-[#A7CFF2] outline-none transition-all"
                                />
                            </div>
                            <div>
                                <label className="block text-sm font-medium text-[var(--fg)] mb-1">
                                    Time
                                </label>
                                <input
                                    type="time"
                                    value={editForm.time}
                                    onChange={(e) => setEditForm({ ...editForm, time: e.target.value })}
                                    className="w-full px-3 py-2 border border-[var(--border)] rounded-lg focus:ring-2 focus:ring-[#A7CFF2] focus:border-[#A7CFF2] outline-none transition-all"
                                />
                            </div>
                            <div>
                                <label className="block text-sm font-medium text-[var(--fg)] mb-1">
                                    Details
                                </label>
                                <input
                                    type="text"
                                    value={editForm.detail}
                                    onChange={(e) => setEditForm({ ...editForm, detail: e.target.value })}
                                    className="w-full px-3 py-2 border border-[var(--border)] rounded-lg focus:ring-2 focus:ring-[#A7CFF2] focus:border-[#A7CFF2] outline-none transition-all"
                                    placeholder="Enter details..."
                                />
                            </div>
                        </div>
                        <div className="p-6 border-t border-[var(--border)] flex gap-3 justify-end bg-gray-50">
                            <button
                                className="px-4 py-2 text-sm font-medium text-[var(--fg-muted)] bg-white border border-[var(--border)] rounded-lg hover:bg-gray-50 transition-colors"
                                onClick={handleCloseEdit}
                            >
                                Cancel
                            </button>
                            <button
                                className="px-4 py-2 text-sm font-medium text-white bg-[#A7CFF2] rounded-lg hover:bg-[#93bfd9] transition-colors"
                                onClick={handleSaveEdit}
                            >
                                Save Changes
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}
