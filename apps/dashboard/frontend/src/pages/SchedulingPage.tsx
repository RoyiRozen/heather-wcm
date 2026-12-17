/**
 * Scheduling Page
 * Display and manage AI-detected scheduled appointments requiring approval
 */

import { useState, useEffect, useCallback } from 'react';
import { api, type ScheduledAppointment, type SchedulingStatistics } from '../api';

// Status badge colors
const statusColors: Record<string, string> = {
    pending_approval: 'bg-yellow-100 text-yellow-800 border-yellow-200',
    approved: 'bg-green-100 text-green-800 border-green-200',
    rejected: 'bg-red-100 text-red-800 border-red-200',
    confirmed: 'bg-blue-100 text-blue-800 border-blue-200',
    cancelled: 'bg-gray-100 text-gray-600 border-gray-200',
    completed: 'bg-emerald-100 text-emerald-800 border-emerald-200',
    no_show: 'bg-orange-100 text-orange-800 border-orange-200',
};

// Priority badge colors
const priorityColors: Record<string, string> = {
    urgent: 'bg-red-500 text-white',
    normal: 'bg-blue-500 text-white',
    low: 'bg-gray-400 text-white',
};

// Appointment type labels
const appointmentTypeLabels: Record<string, string> = {
    follow_up_visit: 'Follow-up Visit',
    specialist_referral: 'Specialist Referral',
    lab_work: 'Lab Work',
    medication_review: 'Medication Review',
    primary_care: 'Primary Care',
    cardiology: 'Cardiology',
    telehealth: 'Telehealth',
    other: 'Other',
};

function formatDate(dateStr: string | null | undefined): string {
    if (!dateStr) return 'Not specified';
    const date = new Date(dateStr);
    return date.toLocaleDateString('en-US', {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        year: 'numeric',
    });
}

function formatDateTime(dateStr: string | null | undefined): string {
    if (!dateStr) return 'Not specified';
    const date = new Date(dateStr);
    return date.toLocaleString('en-US', {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
    });
}

function getPatientName(appointment: ScheduledAppointment): string {
    if (appointment.patient?.firstName || appointment.patient?.lastName) {
        return `${appointment.patient.firstName || ''} ${appointment.patient.lastName || ''}`.trim();
    }
    return appointment.patient?.phone || 'Unknown Patient';
}

export default function SchedulingPage() {
    const [appointments, setAppointments] = useState<ScheduledAppointment[]>([]);
    const [statistics, setStatistics] = useState<SchedulingStatistics | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [activeTab, setActiveTab] = useState<'pending' | 'all' | 'upcoming'>('pending');
    const [selectedAppointment, setSelectedAppointment] = useState<ScheduledAppointment | null>(null);
    const [showApproveModal, setShowApproveModal] = useState(false);
    const [showRejectModal, setShowRejectModal] = useState(false);
    const [actionLoading, setActionLoading] = useState(false);

    // Approval form state
    const [approvalDate, setApprovalDate] = useState('');
    const [approvalNotes, setApprovalNotes] = useState('');
    const [rejectReason, setRejectReason] = useState('');

    const fetchAppointments = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
            let response;
            switch (activeTab) {
                case 'pending':
                    response = await api.getPendingScheduledAppointments();
                    break;
                case 'upcoming':
                    response = await api.getUpcomingScheduledAppointments(14);
                    break;
                default:
                    response = await api.getScheduledAppointments();
            }
            setAppointments(response.appointments);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to fetch appointments');
        } finally {
            setLoading(false);
        }
    }, [activeTab]);

    const fetchStatistics = useCallback(async () => {
        try {
            const stats = await api.getSchedulingStatistics();
            setStatistics(stats);
        } catch (err) {
            console.error('Failed to fetch statistics:', err);
        }
    }, []);

    useEffect(() => {
        fetchAppointments();
        fetchStatistics();
    }, [fetchAppointments, fetchStatistics]);

    const handleApprove = async () => {
        if (!selectedAppointment || !approvalDate) return;

        setActionLoading(true);
        try {
            await api.approveScheduledAppointment(
                selectedAppointment.id,
                approvalDate,
                approvalNotes || undefined
            );
            setShowApproveModal(false);
            setSelectedAppointment(null);
            setApprovalDate('');
            setApprovalNotes('');
            fetchAppointments();
            fetchStatistics();
        } catch (err) {
            alert(err instanceof Error ? err.message : 'Failed to approve appointment');
        } finally {
            setActionLoading(false);
        }
    };

    const handleReject = async () => {
        if (!selectedAppointment || !rejectReason) return;

        setActionLoading(true);
        try {
            await api.rejectScheduledAppointment(selectedAppointment.id, rejectReason);
            setShowRejectModal(false);
            setSelectedAppointment(null);
            setRejectReason('');
            fetchAppointments();
            fetchStatistics();
        } catch (err) {
            alert(err instanceof Error ? err.message : 'Failed to reject appointment');
        } finally {
            setActionLoading(false);
        }
    };

    const openApproveModal = (appointment: ScheduledAppointment) => {
        setSelectedAppointment(appointment);
        // Pre-populate with suggested date if available
        if (appointment.suggestedDate) {
            const date = new Date(appointment.suggestedDate);
            setApprovalDate(date.toISOString().slice(0, 16)); // datetime-local format
        } else {
            const defaultDate = new Date();
            defaultDate.setDate(defaultDate.getDate() + 1);
            setApprovalDate(defaultDate.toISOString().slice(0, 16));
        }
        setShowApproveModal(true);
    };

    const openRejectModal = (appointment: ScheduledAppointment) => {
        setSelectedAppointment(appointment);
        setShowRejectModal(true);
    };

    const tabCounts = {
        pending: statistics?.pendingCount || 0,
        upcoming: statistics?.upcomingThisWeek || 0,
        all: statistics?.total || 0,
    };

    return (
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
            {/* Header */}
            <div className="flex items-center justify-between mb-8">
                <div>
                    <h1 className="text-2xl font-bold text-[var(--fg)]">Scheduling</h1>
                    <p className="text-sm text-[var(--fg-muted)] mt-1">
                        Manage AI-detected appointment requests requiring approval
                    </p>
                </div>
                {/* Stats Summary */}
                {statistics && (
                    <div className="flex gap-6">
                        <div className="text-center">
                            <div className="text-2xl font-bold text-yellow-600">{statistics.pendingCount}</div>
                            <div className="text-xs text-[var(--fg-muted)]">Pending</div>
                        </div>
                        <div className="text-center">
                            <div className="text-2xl font-bold text-green-600">{statistics.upcomingThisWeek}</div>
                            <div className="text-xs text-[var(--fg-muted)]">This Week</div>
                        </div>
                        <div className="text-center">
                            <div className="text-2xl font-bold text-blue-600">{statistics.total}</div>
                            <div className="text-xs text-[var(--fg-muted)]">Total</div>
                        </div>
                    </div>
                )}
            </div>

            {/* Tabs */}
            <div className="flex gap-1 mb-6 border-b border-[var(--border)]">
                {(['pending', 'upcoming', 'all'] as const).map((tab) => (
                    <button
                        key={tab}
                        onClick={() => setActiveTab(tab)}
                        className={`px-4 py-3 text-sm font-medium transition-colors relative ${activeTab === tab
                                ? 'text-[var(--brand-primary)]'
                                : 'text-[var(--fg-muted)] hover:text-[var(--fg)]'
                            }`}
                    >
                        {tab === 'pending' && 'Pending Approval'}
                        {tab === 'upcoming' && 'Upcoming'}
                        {tab === 'all' && 'All Appointments'}
                        {tabCounts[tab] > 0 && (
                            <span
                                className={`ml-2 px-2 py-0.5 text-xs rounded-full ${tab === 'pending'
                                        ? 'bg-yellow-100 text-yellow-700'
                                        : 'bg-gray-100 text-gray-600'
                                    }`}
                            >
                                {tabCounts[tab]}
                            </span>
                        )}
                        {activeTab === tab && (
                            <div className="absolute bottom-0 left-0 right-0 h-0.5 bg-[var(--brand-primary)]" />
                        )}
                    </button>
                ))}
            </div>

            {/* Content */}
            {loading && (
                <div className="text-center py-12 text-[var(--fg-muted)]">Loading appointments...</div>
            )}

            {error && (
                <div className="bg-red-50 border border-red-200 rounded-lg p-4 text-red-700">{error}</div>
            )}

            {!loading && !error && appointments.length === 0 && (
                <div className="text-center py-12">
                    <div className="text-4xl mb-4">📅</div>
                    <p className="text-[var(--fg-muted)]">
                        {activeTab === 'pending'
                            ? 'No pending appointments to review'
                            : activeTab === 'upcoming'
                                ? 'No upcoming appointments scheduled'
                                : 'No scheduled appointments yet'}
                    </p>
                </div>
            )}

            {!loading && !error && appointments.length > 0 && (
                <div className="space-y-4">
                    {appointments.map((appointment) => (
                        <div
                            key={appointment.id}
                            className="bg-white rounded-lg border border-[var(--border)] p-6 hover:shadow-md transition-shadow"
                        >
                            <div className="flex items-start justify-between">
                                <div className="flex-1">
                                    {/* Header Row */}
                                    <div className="flex items-center gap-3 mb-2">
                                        <span className="font-semibold text-lg text-[var(--fg)]">
                                            {getPatientName(appointment)}
                                        </span>
                                        {appointment.priority && appointment.priority !== 'normal' && (
                                            <span
                                                className={`px-2 py-0.5 text-xs font-medium rounded ${priorityColors[appointment.priority] || 'bg-gray-100'
                                                    }`}
                                            >
                                                {appointment.priority.toUpperCase()}
                                            </span>
                                        )}
                                        <span
                                            className={`px-2 py-0.5 text-xs font-medium rounded border ${statusColors[appointment.status] || 'bg-gray-100'
                                                }`}
                                        >
                                            {appointment.status.replace('_', ' ').toUpperCase()}
                                        </span>
                                    </div>

                                    {/* Appointment Details */}
                                    <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-sm mb-3">
                                        <div>
                                            <div className="text-[var(--fg-muted)]">Type</div>
                                            <div className="font-medium">
                                                {appointmentTypeLabels[appointment.appointmentType] ||
                                                    appointment.appointmentType}
                                            </div>
                                        </div>
                                        <div>
                                            <div className="text-[var(--fg-muted)]">Suggested Date</div>
                                            <div className="font-medium">{formatDate(appointment.suggestedDate)}</div>
                                        </div>
                                        <div>
                                            <div className="text-[var(--fg-muted)]">Suggested Time</div>
                                            <div className="font-medium">{appointment.suggestedTime || 'Flexible'}</div>
                                        </div>
                                        {appointment.confirmedDate && (
                                            <div>
                                                <div className="text-[var(--fg-muted)]">Confirmed Date</div>
                                                <div className="font-medium text-green-600">
                                                    {formatDateTime(appointment.confirmedDate)}
                                                </div>
                                            </div>
                                        )}
                                    </div>

                                    {/* Reason */}
                                    {appointment.reason && (
                                        <div className="mb-3">
                                            <div className="text-xs text-[var(--fg-muted)] mb-1">Reason</div>
                                            <div className="text-sm text-[var(--fg)]">{appointment.reason}</div>
                                        </div>
                                    )}

                                    {/* Patient Message */}
                                    {appointment.patientMessage && (
                                        <div className="bg-[var(--bg-elevated)] rounded p-3 text-sm">
                                            <span className="text-[var(--fg-muted)]">Patient said: </span>
                                            <span className="italic">"{appointment.patientMessage}"</span>
                                        </div>
                                    )}

                                    {/* Source & Created */}
                                    <div className="flex gap-4 mt-3 text-xs text-[var(--fg-muted)]">
                                        <span>Source: {appointment.source.replace('_', ' ')}</span>
                                        <span>Created: {formatDate(appointment.createdAt)}</span>
                                        {appointment.reviewerNotes && (
                                            <span>Notes: {appointment.reviewerNotes}</span>
                                        )}
                                    </div>
                                </div>

                                {/* Actions */}
                                {appointment.status === 'pending_approval' && (
                                    <div className="flex gap-2 ml-4">
                                        <button
                                            onClick={() => openApproveModal(appointment)}
                                            className="px-4 py-2 bg-green-600 text-white rounded-lg hover:bg-green-700 transition-colors text-sm font-medium"
                                        >
                                            Approve
                                        </button>
                                        <button
                                            onClick={() => openRejectModal(appointment)}
                                            className="px-4 py-2 border border-red-300 text-red-600 rounded-lg hover:bg-red-50 transition-colors text-sm font-medium"
                                        >
                                            Reject
                                        </button>
                                    </div>
                                )}
                            </div>
                        </div>
                    ))}
                </div>
            )}

            {/* Approve Modal */}
            {showApproveModal && selectedAppointment && (
                <div className="fixed inset-0 bg-gray-600 bg-opacity-50 flex items-center justify-center z-50">
                    <div className="bg-white rounded-lg shadow-xl p-6 w-full max-w-md">
                        <h3 className="text-lg font-semibold mb-4">Approve Appointment</h3>
                        <p className="text-sm text-[var(--fg-muted)] mb-4">
                            Approving appointment for{' '}
                            <strong>{getPatientName(selectedAppointment)}</strong>
                        </p>

                        <div className="space-y-4">
                            <div>
                                <label className="block text-sm font-medium mb-1">Confirmed Date & Time *</label>
                                <input
                                    type="datetime-local"
                                    value={approvalDate}
                                    onChange={(e) => setApprovalDate(e.target.value)}
                                    className="w-full px-3 py-2 border border-[var(--border)] rounded-lg focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]"
                                    required
                                />
                            </div>
                            <div>
                                <label className="block text-sm font-medium mb-1">Notes (optional)</label>
                                <textarea
                                    value={approvalNotes}
                                    onChange={(e) => setApprovalNotes(e.target.value)}
                                    rows={3}
                                    placeholder="Any notes about this appointment..."
                                    className="w-full px-3 py-2 border border-[var(--border)] rounded-lg focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]"
                                />
                            </div>
                        </div>

                        <div className="flex gap-3 mt-6 justify-end">
                            <button
                                onClick={() => {
                                    setShowApproveModal(false);
                                    setApprovalDate('');
                                    setApprovalNotes('');
                                }}
                                className="px-4 py-2 border border-[var(--border)] rounded-lg hover:bg-gray-50"
                                disabled={actionLoading}
                            >
                                Cancel
                            </button>
                            <button
                                onClick={handleApprove}
                                disabled={!approvalDate || actionLoading}
                                className="px-4 py-2 bg-green-600 text-white rounded-lg hover:bg-green-700 disabled:opacity-50"
                            >
                                {actionLoading ? 'Approving...' : 'Confirm Approval'}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* Reject Modal */}
            {showRejectModal && selectedAppointment && (
                <div className="fixed inset-0 bg-gray-600 bg-opacity-50 flex items-center justify-center z-50">
                    <div className="bg-white rounded-lg shadow-xl p-6 w-full max-w-md">
                        <h3 className="text-lg font-semibold mb-4">Reject Appointment</h3>
                        <p className="text-sm text-[var(--fg-muted)] mb-4">
                            Rejecting appointment request for{' '}
                            <strong>{getPatientName(selectedAppointment)}</strong>
                        </p>

                        <div>
                            <label className="block text-sm font-medium mb-1">Reason for rejection *</label>
                            <textarea
                                value={rejectReason}
                                onChange={(e) => setRejectReason(e.target.value)}
                                rows={3}
                                placeholder="Please provide a reason for rejecting this appointment request..."
                                className="w-full px-3 py-2 border border-[var(--border)] rounded-lg focus:outline-none focus:ring-2 focus:ring-red-500"
                                required
                            />
                        </div>

                        <div className="flex gap-3 mt-6 justify-end">
                            <button
                                onClick={() => {
                                    setShowRejectModal(false);
                                    setRejectReason('');
                                }}
                                className="px-4 py-2 border border-[var(--border)] rounded-lg hover:bg-gray-50"
                                disabled={actionLoading}
                            >
                                Cancel
                            </button>
                            <button
                                onClick={handleReject}
                                disabled={!rejectReason || actionLoading}
                                className="px-4 py-2 bg-red-600 text-white rounded-lg hover:bg-red-700 disabled:opacity-50"
                            >
                                {actionLoading ? 'Rejecting...' : 'Confirm Rejection'}
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}
