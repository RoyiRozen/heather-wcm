/**
 * Escalations — demo-clean view of every alert Heather raised for the care team.
 *
 * Each row: patient, trigger (derived from the triage promptType / reason),
 * severity, time, and a clear "provider notified" state. Styled with the
 * Clinician Dashboard brand tokens (cc-root) so it reads as the same product.
 */
import { useEffect, useMemo, useState } from 'react';
import { motion } from 'framer-motion';
import {
  AlertTriangle,
  ArrowUpRight,
  Bell,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Quote,
  RefreshCw,
  Siren,
} from 'lucide-react';
import { api, type Escalation } from '../api';
import { dashboardWS } from '../lib/dashboard-websocket';
import '../lib/command-center/tokens.css';
import { PageFailureBanner, PageHeader, PageShell, PageSkippedNote, Spinner, tierColor, ZoneBadge } from '../components/command-center/primitives';
import { zoneForLevel } from '../lib/command-center/zones';

type StatusFilter = 'all' | Escalation['status'];

function navigate(path: string) {
  window.history.pushState({}, '', path);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

const LEVEL_META: Record<Escalation['level'], { label: string; tier: 'red' | 'amber' | 'green' }> = {
  emergency: { label: 'Emergency', tier: 'red' },
  urgent: { label: 'Urgent', tier: 'amber' },
  moderate: { label: 'Moderate', tier: 'green' },
};

/** Map the triage promptType to a care-manager-readable trigger. */
const TRIGGER_LABEL: Record<string, string> = {
  'chest-pain-syncope': 'Warning symptom · chest pain / fainting',
  'weight-gain-rapid': 'Warning symptom · rapid weight gain',
  weight_gain_trend: 'Warning symptom · weight gain trend',
  'dyspnea-worsening': 'Warning symptom · worsening breathlessness',
  'edema-new-worsening': 'Warning symptom · new or worsening swelling',
  'severe-fatigue': 'Warning symptom · severe fatigue',
  'hypoperfusion-signs': 'Warning symptom · poor perfusion signs',
  'hypotension-fall-risk': 'Warning symptom · low blood pressure / fall risk',
  'infection-signs': 'Warning symptom · infection signs',
  'copd-yellow-zone': 'Warning symptom · COPD yellow zone',
  'copd-exacerbation': 'Warning symptom · COPD exacerbation',
  'rescue-inhaler-overuse': 'Warning symptom · rescue inhaler overuse',
  'medication-non-adherence': 'Medications · missed doses',
  'medication-dosing-error': 'Medications · dosing error',
  'medication-refill-request': 'Medications · refill / access barrier',
};

function triggerLabel(esc: Escalation): string {
  const mapped = TRIGGER_LABEL[esc.promptType];
  if (mapped) return mapped;
  const text = `${esc.reason || ''} ${esc.messageContext || ''}`;
  if (/(asked|wants|requested|would like).{0,30}(provider|doctor|physician|nurse|call ?back|speak)/i.test(text)) {
    return 'Asked for provider';
  }
  if (esc.promptType) {
    const human = esc.promptType.replace(/[-_]/g, ' ');
    return human.charAt(0).toUpperCase() + human.slice(1);
  }
  return 'Flagged by Heather';
}

/** "Provider notified" state derived from the review workflow status. */
const NOTIFY_META: Record<Escalation['status'], { label: string; fg: string; bg: string; icon: 'pending' | 'check' }> = {
  unreviewed: { label: 'Awaiting review', fg: 'var(--cc-red)', bg: 'var(--cc-red-bg)', icon: 'pending' },
  reviewed: { label: 'Provider notified', fg: 'var(--cc-sky-deeper)', bg: 'var(--cc-sky-bg)', icon: 'check' },
  resolved: { label: 'Resolved', fg: '#3d705b', bg: 'var(--cc-green-bg)', icon: 'check' },
};

function formatTimeSince(dateStr: string): string {
  const diffMs = Date.now() - new Date(dateStr).getTime();
  const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays > 0) return `${diffDays}d ${diffHours % 24}h ago`;
  if (diffHours > 0) return `${diffHours}h ago`;
  return `${Math.max(1, Math.floor(diffMs / (1000 * 60)))}m ago`;
}

function formatPatientName(esc: Escalation): string {
  const name = `${esc.patient?.firstName || ''} ${esc.patient?.lastName || ''}`.trim();
  return name || 'Unknown patient';
}

const FILTERS: { value: StatusFilter; label: string }[] = [
  { value: 'unreviewed', label: 'Needs review' },
  { value: 'reviewed', label: 'Provider notified' },
  { value: 'resolved', label: 'Resolved' },
  { value: 'all', label: 'All' },
];

export default function EscalationsPage() {
  const [escalations, setEscalations] = useState<Escalation[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('unreviewed');
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  useEffect(() => {
    loadEscalations();

    dashboardWS.connect().catch(() => {
      // polling fallback inside dashboardWS
    });

    const refresh = () => {
      void loadEscalations();
    };

    const unsubscribeEscalation = dashboardWS.on('escalation:created', refresh);
    const unsubscribeConnected = dashboardWS.on('connected', refresh);

    return () => {
      unsubscribeEscalation();
      unsubscribeConnected();
    };
  }, []);

  const loadEscalations = async () => {
    try {
      setLoading(true);
      setError(null);
      const data = await api.getEscalations();
      setEscalations(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load escalations');
    } finally {
      setLoading(false);
    }
  };

  const counts = useMemo(() => {
    const c: Record<StatusFilter, number> = { all: escalations.length, unreviewed: 0, reviewed: 0, resolved: 0 };
    for (const e of escalations) c[e.status] += 1;
    return c;
  }, [escalations]);

  const filteredEscalations = useMemo(() => {
    const list =
      statusFilter === 'all' ? escalations : escalations.filter((e) => e.status === statusFilter);
    const levelOrder: Record<Escalation['level'], number> = { emergency: 0, urgent: 1, moderate: 2 };
    return [...list].sort((a, b) => {
      // Open alerts first, worst severity first, then newest.
      if (statusFilter === 'all' && a.status !== b.status) {
        const statusOrder = { unreviewed: 0, reviewed: 1, resolved: 2 };
        return statusOrder[a.status] - statusOrder[b.status];
      }
      if (levelOrder[a.level] !== levelOrder[b.level]) return levelOrder[a.level] - levelOrder[b.level];
      return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    });
  }, [escalations, statusFilter]);

  const updateStatus = async (id: string, status: Escalation['status']) => {
    try {
      setUpdatingId(id);
      const updated = await api.updateEscalationStatus(id, status);
      setEscalations((prev) => prev.map((e) => (e.id === id ? { ...e, status: updated.status } : e)));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update escalation');
    } finally {
      setUpdatingId(null);
    }
  };

  return (
    <div className="cc-root cc-root--fill">
      <PageShell narrow>
        <PageHeader
          eyebrow="Care Team · Escalations"
          title={
            <>
              Escalations
              {!loading && counts.unreviewed > 0 && (
                <span style={{ color: 'var(--cc-red)' }}> · {counts.unreviewed} need review</span>
              )}
            </>
          }
          sub="Alerts Heather raised from discharge follow-up calls: warning symptoms, medication issues, and provider requests."
          actions={
            <button type="button" onClick={() => void loadEscalations()} className="cc-btn" style={{ minHeight: 40 }}>
              <RefreshCw size={15} aria-hidden /> Refresh
            </button>
          }
        />

        {/* Filter pills */}
        <div className="mb-6 flex flex-wrap items-center gap-2" role="group" aria-label="Filter escalations by status">
          {FILTERS.map((f) => {
            const active = statusFilter === f.value;
            return (
              <button
                key={f.value}
                type="button"
                onClick={() => setStatusFilter(f.value)}
                aria-pressed={active}
                className="cc-chip"
                style={{ minHeight: 36 }}
              >
                {f.label}
                <span className="cc-mono" style={{ opacity: 0.75 }}>{counts[f.value]}</span>
              </button>
            );
          })}
        </div>

        {error && (
          <div className="cc-banner cc-banner--error mb-6" role="alert">
            <AlertTriangle size={18} className="mt-0.5 shrink-0" aria-hidden />
            <span className="min-w-0 break-words">{error}</span>
          </div>
        )}

        {loading ? (
          <Spinner />
        ) : filteredEscalations.length === 0 ? (
          <div className="cc-card cc-empty">
            <CheckCircle2 size={28} style={{ color: 'var(--cc-green)' }} aria-hidden />
            <strong>Nothing here</strong>
            <span>No escalations match this filter.</span>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            {filteredEscalations.map((esc, i) => {
              const level = LEVEL_META[esc.level];
              const lc = tierColor(level.tier);
              const notify = NOTIFY_META[esc.status];
              const isExpanded = expandedId === esc.id;
              const busy = updatingId === esc.id;
              const pageFailed = esc.notificationStatus === 'failed';
              const toggle = () => setExpandedId((cur) => (cur === esc.id ? null : esc.id));

              return (
                <motion.article
                  key={esc.id}
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.35, delay: Math.min(i * 0.04, 0.3), ease: [0.22, 1, 0.36, 1] }}
                  className="cc-card overflow-hidden"
                >
                  <div
                    role="button"
                    tabIndex={0}
                    aria-expanded={isExpanded}
                    className="flex min-h-[64px] cursor-pointer flex-wrap items-center gap-x-3 gap-y-2 px-5 py-3.5 transition-colors hover:bg-[var(--cc-sky-bg)] lg:grid lg:grid-cols-[172px_124px_160px_minmax(0,1fr)_72px_148px_20px]"
                    style={{ background: isExpanded ? '#f7f8fa' : undefined }}
                    onClick={toggle}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        toggle();
                      }
                    }}
                  >
                    {/* Triage zone + SLA (RED = paged now, YELLOW = same-day, no page) */}
                    <span className="inline-flex shrink-0 whitespace-nowrap">
                      <ZoneBadge zone={zoneForLevel(esc.level)} />
                    </span>

                    {/* Severity (granular clinical level) */}
                    <span
                      className="inline-flex shrink-0 items-center justify-center gap-1.5 justify-self-start rounded-full px-3 py-1 text-xs font-bold uppercase"
                      style={{ color: lc.fg, background: lc.bg, letterSpacing: '0.06em', minWidth: 116 }}
                    >
                      {esc.level === 'emergency' && <Siren size={13} aria-hidden />}
                      {level.label}
                    </span>

                    {/* Patient */}
                    <div className="min-w-[140px] lg:min-w-0">
                      <div className="cc-display truncate text-[15px] font-semibold" style={{ color: 'var(--cc-ink)' }}>
                        {formatPatientName(esc)}
                      </div>
                      <div className="cc-mono truncate text-xs" style={{ color: 'var(--cc-ink-soft)' }}>
                        {esc.patient?.phone || 'Not recorded'}
                      </div>
                    </div>

                    {/* Trigger + reason */}
                    <div className="min-w-[220px] flex-1 lg:min-w-0">
                      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="min-w-0 truncate text-[13px] font-semibold" style={{ color: 'var(--cc-ink-soft)' }}>
                          {triggerLabel(esc)}
                        </span>
                        {pageFailed && (
                          <span
                            className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs font-bold"
                            style={{ color: 'var(--cc-red)', background: 'var(--cc-red-bg)', border: '1px solid var(--cc-red)' }}
                          >
                            <AlertTriangle size={12} aria-hidden /> Page not delivered
                          </span>
                        )}
                      </div>
                      <p className="line-clamp-2 text-sm leading-snug" style={{ color: 'var(--cc-ink)' }}>
                        {esc.reason || 'Escalation detected'}
                      </p>
                    </div>

                    {/* Time */}
                    <span className="cc-mono shrink-0 text-[13px]" style={{ color: 'var(--cc-ink-soft)', minWidth: 72, textAlign: 'right' }}>
                      {formatTimeSince(esc.createdAt)}
                    </span>

                    {/* Provider notified state */}
                    <span
                      className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold"
                      style={{ color: notify.fg, background: notify.bg, minWidth: 144 }}
                    >
                      {notify.icon === 'check' ? (
                        <CheckCircle2 size={14} aria-hidden />
                      ) : (
                        <span className="cc-pulse" aria-hidden style={{ width: 7, height: 7, borderRadius: 99, background: notify.fg, display: 'inline-block' }} />
                      )}
                      {notify.label}
                    </span>

                    {isExpanded ? (
                      <ChevronUp size={18} className="shrink-0" style={{ color: 'var(--cc-ink-soft)' }} aria-hidden />
                    ) : (
                      <ChevronDown size={18} className="shrink-0" style={{ color: 'var(--cc-ink-soft)' }} aria-hidden />
                    )}
                  </div>

                  {isExpanded && (
                    <div className="px-5 pb-5" style={{ borderTop: '1px solid var(--cc-line)' }}>
                      {pageFailed && (
                        <div className="mt-4">
                          <PageFailureBanner notificationStatus={esc.notificationStatus} repaged={!!esc.repagedAt} />
                        </div>
                      )}
                      {esc.notificationStatus === 'skipped' && (
                        <div className="mt-4">
                          <PageSkippedNote notificationStatus={esc.notificationStatus} skipReason={esc.notificationSkipReason} />
                        </div>
                      )}
                      <div className="mt-4 grid gap-6 md:grid-cols-2">
                        <div>
                          <div className="cc-eyebrow mb-2 flex items-center gap-1.5">
                            <Quote size={14} aria-hidden /> What the patient said
                          </div>
                          <p className="rounded-xl p-4 text-[15px]" style={{ background: '#f7f8fa', border: '1px solid var(--cc-line)', color: 'var(--cc-ink)', lineHeight: 1.6 }}>
                            {esc.messageContext || esc.reason || 'No quote available.'}
                          </p>
                        </div>
                        <div>
                          <div className="cc-eyebrow mb-2 flex items-center gap-1.5">
                            <Bell size={14} aria-hidden /> Recommended action
                          </div>
                          <p className="text-[15px]" style={{ color: 'var(--cc-ink)', lineHeight: 1.6 }}>
                            {esc.recommendation ||
                              (esc.level === 'emergency'
                                ? 'Call the patient now; escalate to the on-call provider if unstable.'
                                : esc.level === 'urgent'
                                  ? 'Reach out today to clarify symptoms before they worsen.'
                                  : 'Review the context and follow up at the next touchpoint.')}
                          </p>
                          <p className="cc-mono mt-3 text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
                            Raised {new Date(esc.createdAt).toLocaleString()}
                          </p>
                        </div>
                      </div>

                      <div className="mt-5 flex flex-wrap items-center gap-2 border-t pt-4" style={{ borderColor: 'var(--cc-line)' }}>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={(e) => {
                            e.stopPropagation();
                            navigate(`/clinician-dashboard/alert/${esc.id}`);
                          }}
                          className="cc-btn cc-btn--primary"
                          style={{ minHeight: 40 }}
                        >
                          Act on alert <ArrowUpRight size={15} aria-hidden />
                        </button>
                        {esc.status === 'unreviewed' && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={(e) => {
                              e.stopPropagation();
                              void updateStatus(esc.id, 'reviewed');
                            }}
                            className="cc-btn"
                            style={{ minHeight: 40 }}
                          >
                            <CheckCircle2 size={15} style={{ color: 'var(--cc-sky-deep)' }} aria-hidden /> Mark provider notified
                          </button>
                        )}
                        {esc.status !== 'resolved' && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={(e) => {
                              e.stopPropagation();
                              void updateStatus(esc.id, 'resolved');
                            }}
                            className="cc-btn"
                            style={{ minHeight: 40 }}
                          >
                            <CheckCircle2 size={15} style={{ color: 'var(--cc-green)' }} aria-hidden /> Resolve
                          </button>
                        )}
                        {esc.patient?.id && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              navigate(`/clinician-dashboard/patient/${esc.patient!.id}`);
                            }}
                            className="ml-auto inline-flex min-h-[40px] items-center gap-1 px-2 text-sm font-semibold transition-colors hover:text-[var(--cc-sky-deeper)]"
                            style={{ color: 'var(--cc-sky-deep)' }}
                          >
                            Open profile <ArrowUpRight size={15} aria-hidden />
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </motion.article>
              );
            })}
          </div>
        )}
      </PageShell>
    </div>
  );
}
