/**
 * Comprehensive Analytics Dashboard
 * Advanced monitoring and data analysis tools for patient tracking
 */

import { useState, useEffect } from 'react';
import { useI18n } from './lib/i18n';
import { api, type Patient } from './api';

interface AnalyticsData {
  totalPatients: number;
  totalMessages: number;
  totalEscalations: number;
  escalationsByLevel: {
    emergency: number;
    urgent: number;
    moderate: number;
  };
  escalationsByStatus: {
    unreviewed: number;
    reviewed: number;
    resolved: number;
  };
  messagesByDirection: {
    inbound: number;
    outbound: number;
  };
}

interface EscalationWithPatient {
  id: string;
  patientId: string;
  level: string;
  status: string;
  reason: string;
  createdAt: string;
  patient?: {
    id: string;
    phone: string;
    language: string;
  };
}

export default function Analytics() {
  const { t } = useI18n();
  const [analytics, setAnalytics] = useState<AnalyticsData | null>(null);
  const [patients, setPatients] = useState<Patient[]>([]);
  const [escalations, setEscalations] = useState<EscalationWithPatient[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [timeRange, setTimeRange] = useState<'7d' | '30d' | 'all'>('7d');

  useEffect(() => {
    fetchAllData();
  }, []);

  const fetchAllData = async () => {
    try {
      setLoading(true);
      setError(null);

      const [analyticsData, patientsData, escalationsData] = await Promise.all([
        api.getAnalytics(),
        api.getPatients(),
        fetch('/api/escalations').then(r => r.json()),
      ]);

      setAnalytics(analyticsData);
      setPatients(patientsData);
      setEscalations(escalationsData);
    } catch (err) {
      console.error('Analytics fetch error:', err);
      setError(err instanceof Error ? err.message : 'Failed to load analytics');
    } finally {
      setLoading(false);
    }
  };

  // Calculate at-risk patients
  const atRiskPatients = patients.filter(p => {
    const unreviewedEscalations = escalations.filter(
      e => e.patientId === p.id && e.status === 'unreviewed'
    );
    return unreviewedEscalations.length > 0;
  }).slice(0, 5);

  // Calculate recent escalations (last 24 hours)
  const recentEscalations = escalations.filter(e => {
    const createdDate = new Date(e.createdAt);
    const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    return createdDate > dayAgo;
  }).slice(0, 10);

  // Calculate escalation rate over time (simplified)
  const getEscalationTrend = () => {
    const now = new Date();
    const ranges = timeRange === '7d' ? 7 : timeRange === '30d' ? 30 : 90;
    const counts: number[] = [];

    for (let i = ranges - 1; i >= 0; i--) {
      const date = new Date(now);
      date.setDate(date.getDate() - i);
      date.setHours(0, 0, 0, 0);

      const nextDate = new Date(date);
      nextDate.setDate(nextDate.getDate() + 1);

      const count = escalations.filter(e => {
        const eDate = new Date(e.createdAt);
        return eDate >= date && eDate < nextDate;
      }).length;

      counts.push(count);
    }

    return counts;
  };

  const escalationTrend = analytics ? getEscalationTrend() : [];
  const maxTrendValue = Math.max(...escalationTrend, 1);

  if (loading) {
    return (
      <div className="min-h-screen bg-white flex items-center justify-center">
        <div className="text-center">
          <div className="inline-block animate-spin rounded-full h-12 w-12 border-b-2 border-[var(--brand-primary)]"></div>
          <p className="mt-4 text-[var(--fg-muted)]">{t('analytics.loading')}</p>
        </div>
      </div>
    );
  }

  if (error || !analytics) {
    return (
      <div className="min-h-screen bg-white flex items-center justify-center">
        <div className="text-center">
          <div className="text-[#c45f56] text-xl mb-4">⚠️ {error || t('common.noData')}</div>
          <button
            onClick={fetchAllData}
            className="px-4 py-2 bg-[var(--brand-primary)] text-white rounded-lg hover:opacity-90 transition-opacity"
          >
            {t('common.retry')}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen">

      <div className="max-w-7xl mx-auto px-6 py-8">
        {/* Header */}
        <div className="mb-8">
          <h1 className="text-3xl font-bold text-[var(--fg)] mb-2">{t('analytics.title')}</h1>
          <p className="text-[var(--fg-muted)]">
            {t('analytics.subtitle')}
          </p>
        </div>

        {/* Time Range Filter */}
        <div className="mb-6 flex items-center gap-2">
          <span className="text-sm text-[var(--fg-muted)]">{t('analytics.timeRange')}</span>
          <div className="inline-flex rounded-lg border border-[var(--border)] overflow-hidden">
            {(['7d', '30d', 'all'] as const).map(range => (
              <button
                key={range}
                onClick={() => setTimeRange(range)}
                className={`px-4 py-2 text-sm font-medium transition-colors ${timeRange === range
                  ? 'bg-[var(--brand-primary)] text-white'
                  : 'bg-white text-[var(--fg)] hover:bg-gray-50'
                  }`}
              >
                {range === '7d' ? t('analytics.range.7d') : range === '30d' ? t('analytics.range.30d') : t('analytics.range.all')}
              </button>
            ))}
          </div>
        </div>

        {/* Overview Cards */}
        <div className="grid grid-cols-1 md:grid-cols-4 gap-6 mb-8">
          <div className="card p-6">
            <div className="text-sm text-[var(--fg-muted)] mb-2">{t('analytics.totalPatients')}</div>
            <div className="text-4xl font-bold text-[var(--fg)]">{analytics.totalPatients}</div>
            <div className="text-xs text-[var(--fg-muted)] mt-2">{t('analytics.activeInSystem')}</div>
          </div>
          <div className="card p-6">
            <div className="text-sm text-[var(--fg-muted)] mb-2">{t('analytics.totalMessages')}</div>
            <div className="text-4xl font-bold text-[var(--brand-primary)]">{analytics.totalMessages}</div>
            <div className="text-xs text-[var(--fg-muted)] mt-2">{t('analytics.allConversations')}</div>
          </div>
          <div className="card p-6">
            <div className="text-sm text-[var(--fg-muted)] mb-2">{t('analytics.totalEscalations')}</div>
            <div className="text-4xl font-bold text-[#BBBAD9]">{analytics.totalEscalations}</div>
            <div className="text-xs text-[var(--fg-muted)] mt-2">{t('analytics.allAlerts')}</div>
          </div>
          <div className="card p-6 bg-gradient-to-br from-[#EF4444]/10 to-[#BBBAD9]/10">
            <div className="text-sm text-[var(--fg-muted)] mb-2">{t('analytics.unreviewed')}</div>
            <div className="text-4xl font-bold text-[#EF4444]">{analytics.escalationsByStatus.unreviewed}</div>
            <div className="text-xs text-[#EF4444] mt-2 font-medium">⚠️ {t('analytics.needsAttention')}</div>
          </div>
        </div>

        {/* At-Risk Patients Monitor */}
        <div className="card p-6 mb-8">
          <h2 className="text-xl font-bold text-[var(--fg)] mb-4">⚠️ {t('analytics.atRisk')}</h2>
          {atRiskPatients.length === 0 ? (
            <div className="text-center py-8 text-[var(--fg-muted)]">
              {t('analytics.noAtRisk')}
            </div>
          ) : (
            <div className="space-y-3">
              {atRiskPatients.map(patient => {
                const patientEscalations = escalations.filter(
                  e => e.patientId === patient.id && e.status === 'unreviewed'
                );
                const highestLevel = patientEscalations.some(e => e.level === 'emergency')
                  ? 'emergency'
                  : patientEscalations.some(e => e.level === 'urgent')
                    ? 'urgent'
                    : 'moderate';

                return (
                  <div
                    key={patient.id}
                    className={`p-4 rounded-lg border-l-4 ${highestLevel === 'emergency'
                      ? 'bg-[#EF4444]/10 border-[#EF4444]'
                      : highestLevel === 'urgent'
                        ? 'bg-[#BBBAD9]/10 border-[#BBBAD9]'
                        : 'bg-[#A7CFF2]/10 border-[#A7CFF2]'
                      }`}
                  >
                    <div className="flex items-center justify-between">
                      <div className="flex-1">
                        <div className="flex items-center gap-3">
                          <span className="font-semibold text-[var(--fg)]">
                            {patient.firstName} {patient.lastName}
                          </span>
                          <span
                            className={`px-2 py-1 rounded text-xs font-bold ${highestLevel === 'emergency'
                              ? 'bg-[#EF4444] text-white'
                              : highestLevel === 'urgent'
                                ? 'bg-[#BBBAD9] text-white'
                                : 'bg-[#A7CFF2] text-white'
                              }`}
                          >
                            {highestLevel.toUpperCase()}
                          </span>
                        </div>
                        <div className="text-sm text-[var(--fg-muted)] mt-1">
                          {patientEscalations.length} {t('analytics.unreviewedEscalations')}
                        </div>
                      </div>
                      <a
                        href={`/patient/${patient.id}`}
                        className="px-4 py-2 bg-[var(--brand-primary)] text-white rounded-lg hover:opacity-90 transition-opacity text-sm font-medium"
                      >
                        {t('common.viewPatient')}
                      </a>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Two Column Layout */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 mb-8">
          {/* Escalation Levels */}
          <div className="card p-6">
            <h2 className="text-xl font-bold text-[var(--fg)] mb-6">{t('analytics.byLevel')}</h2>
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <span className="text-[var(--fg)] font-medium">{t('analytics.level.emergency')}</span>
                <div className="flex items-center gap-3 flex-1 max-w-md">
                  <div className="flex-1 bg-gray-200 rounded-full h-3">
                    <div
                      className="bg-[#EF4444] h-3 rounded-full transition-all"
                      style={{
                        width: `${(analytics.escalationsByLevel.emergency / (analytics.totalEscalations || 1)) * 100}%`,
                      }}
                    />
                  </div>
                  <span className="text-[var(--fg)] font-bold w-12 text-right">
                    {analytics.escalationsByLevel.emergency}
                  </span>
                </div>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-[var(--fg)] font-medium">{t('analytics.level.urgent')}</span>
                <div className="flex items-center gap-3 flex-1 max-w-md">
                  <div className="flex-1 bg-gray-200 rounded-full h-3">
                    <div
                      className="bg-[#BBBAD9] h-3 rounded-full transition-all"
                      style={{
                        width: `${(analytics.escalationsByLevel.urgent / (analytics.totalEscalations || 1)) * 100}%`,
                      }}
                    />
                  </div>
                  <span className="text-[var(--fg)] font-bold w-12 text-right">
                    {analytics.escalationsByLevel.urgent}
                  </span>
                </div>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-[var(--fg)] font-medium">{t('analytics.level.moderate')}</span>
                <div className="flex items-center gap-3 flex-1 max-w-md">
                  <div className="flex-1 bg-gray-200 rounded-full h-3">
                    <div
                      className="bg-[#A7CFF2] h-3 rounded-full transition-all"
                      style={{
                        width: `${(analytics.escalationsByLevel.moderate / (analytics.totalEscalations || 1)) * 100}%`,
                      }}
                    />
                  </div>
                  <span className="text-[var(--fg)] font-bold w-12 text-right">
                    {analytics.escalationsByLevel.moderate}
                  </span>
                </div>
              </div>
            </div>
          </div>

          {/* Escalation Status */}
          <div className="card p-6">
            <h2 className="text-xl font-bold text-[var(--fg)] mb-6">{t('analytics.byStatus')}</h2>
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <span className="text-[var(--fg)] font-medium">{t('analytics.status.unreviewed')}</span>
                <div className="flex items-center gap-3 flex-1 max-w-md">
                  <div className="flex-1 bg-gray-200 rounded-full h-3">
                    <div
                      className="bg-[#BBBAD9] h-3 rounded-full transition-all"
                      style={{
                        width: `${(analytics.escalationsByStatus.unreviewed / (analytics.totalEscalations || 1)) * 100}%`,
                      }}
                    />
                  </div>
                  <span className="text-[var(--fg)] font-bold w-12 text-right">
                    {analytics.escalationsByStatus.unreviewed}
                  </span>
                </div>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-[var(--fg)] font-medium">{t('analytics.status.reviewed')}</span>
                <div className="flex items-center gap-3 flex-1 max-w-md">
                  <div className="flex-1 bg-gray-200 rounded-full h-3">
                    <div
                      className="bg-[#A7CFF2] h-3 rounded-full transition-all"
                      style={{
                        width: `${(analytics.escalationsByStatus.reviewed / (analytics.totalEscalations || 1)) * 100}%`,
                      }}
                    />
                  </div>
                  <span className="text-[var(--fg)] font-bold w-12 text-right">
                    {analytics.escalationsByStatus.reviewed}
                  </span>
                </div>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-[var(--fg)] font-medium">{t('analytics.status.resolved')}</span>
                <div className="flex items-center gap-3 flex-1 max-w-md">
                  <div className="flex-1 bg-gray-200 rounded-full h-3">
                    <div
                      className="bg-gray-600 h-3 rounded-full transition-all"
                      style={{
                        width: `${(analytics.escalationsByStatus.resolved / (analytics.totalEscalations || 1)) * 100}%`,
                      }}
                    />
                  </div>
                  <span className="text-[var(--fg)] font-bold w-12 text-right">
                    {analytics.escalationsByStatus.resolved}
                  </span>
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Escalation Trend Chart */}
        <div className="card p-6 mb-8">
          <h2 className="text-xl font-bold text-[var(--fg)] mb-6">{t('analytics.trend')}</h2>
          <div className="h-64 flex items-end gap-1">
            {escalationTrend.map((count, index) => (
              <div key={index} className="flex-1 flex flex-col items-center">
                <div
                  className="w-full bg-[var(--brand-primary)] rounded-t hover:opacity-80 transition-opacity cursor-pointer"
                  style={{ height: `${(count / maxTrendValue) * 100}%`, minHeight: count > 0 ? '4px' : '0' }}
                  title={`${count} escalations`}
                />
                {index % Math.ceil(escalationTrend.length / 10) === 0 && (
                  <div className="text-xs text-[var(--fg-muted)] mt-2">
                    {timeRange === '7d' ? `Day ${index + 1}` : timeRange === '30d' ? `D${index + 1}` : `Week ${Math.floor(index / 7) + 1}`}
                  </div>
                )}
              </div>
            ))}
          </div>
          <div className="text-center text-sm text-[var(--fg-muted)] mt-4">
            {t('analytics.showing')} {timeRange === '7d' ? t('analytics.range.7d').toLowerCase() : timeRange === '30d' ? t('analytics.range.30d').toLowerCase() : t('analytics.range.all').toLowerCase()}
          </div>
        </div>

        {/* Message Activity and Recent Activity */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {/* Message Activity */}
          <div className="card p-6">
            <h2 className="text-xl font-bold text-[var(--fg)] mb-6">{t('analytics.messageActivity')}</h2>
            <div className="space-y-4">
              <div className="text-center p-6 bg-[var(--bg-elevated)] rounded-lg">
                <div className="text-4xl font-bold text-[var(--brand-primary)] mb-2">
                  {analytics.messagesByDirection.inbound}
                </div>
                <div className="text-[var(--fg-muted)]">{t('analytics.inbound')}</div>
                <div className="text-xs text-[var(--fg-muted)] mt-1">{t('analytics.fromPatients')}</div>
              </div>
              <div className="text-center p-6 bg-[var(--bg-elevated)] rounded-lg">
                <div className="text-4xl font-bold text-[var(--brand-accent)] mb-2">
                  {analytics.messagesByDirection.outbound}
                </div>
                <div className="text-[var(--fg-muted)]">{t('analytics.outbound')}</div>
                <div className="text-xs text-[var(--fg-muted)] mt-1">{t('analytics.toPatients')}</div>
              </div>
            </div>
          </div>

          {/* Recent Activity */}
          <div className="card p-6">
            <h2 className="text-xl font-bold text-[var(--fg)] mb-6">{t('analytics.recentEscalations')}</h2>
            {recentEscalations.length === 0 ? (
              <div className="text-center py-8 text-[var(--fg-muted)]">
                {t('analytics.noRecentEscalations')}
              </div>
            ) : (
              <div className="space-y-2 max-h-80 overflow-y-auto">
                {recentEscalations.map(esc => (
                  <div
                    key={esc.id}
                    className="p-3 bg-[var(--bg-elevated)] rounded-lg hover:bg-gray-100 transition-colors"
                  >
                    <div className="flex items-center justify-between">
                      <span
                        className={`px-2 py-1 rounded text-xs font-bold ${esc.level === 'emergency'
                          ? 'bg-[#EF4444] text-white'
                          : esc.level === 'urgent'
                            ? 'bg-[#BBBAD9] text-white'
                            : 'bg-[#A7CFF2] text-white'
                          }`}
                      >
                        {esc.level.toUpperCase()}
                      </span>
                      <span className="text-xs text-[var(--fg-muted)]">
                        {new Date(esc.createdAt).toLocaleTimeString()}
                      </span>
                    </div>
                    <div className="text-sm text-[var(--fg)] mt-1 truncate">
                      {esc.reason || t('analytics.escalationTriggered')}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
