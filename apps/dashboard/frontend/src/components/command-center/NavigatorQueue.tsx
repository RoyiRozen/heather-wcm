/**
 * Navigator queue — the exceptions Heather could not close herself.
 *
 * `GET /api/heather-activity/navigator-queue` returns only open handoffs
 * (promise not kept, linked escalation/pending item still open) plus any
 * action awaiting a one-tap approval. Every handoff row carries a
 * non-empty proposed action by construction (the insert path throws
 * without one) and a promise state, so the copy here never has to guess.
 *
 * Route: /clinician-dashboard/navigator. Copy says "navigator", never
 * "care manager"; "Clinician Dashboard", never "Command Center". No
 * colored left strokes — reason pills use the brand status palette by
 * severity; a "promise at risk" pill reuses the High tone.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  CircleAlert,
  Clock,
  ListChecks,
  Phone,
  ShieldAlert,
  Sparkles,
  UserRound,
} from 'lucide-react';
import {
  approveNavigatorAction,
  fetchNavigatorQueue,
  fetchNavigatorQueueStatus,
  type NavigatorQueueAction,
  type NavigatorQueueResponse,
  type NavigatorQueueRow,
} from '../../api/navigator-queue';
import { api, completePendingItem, initiateCall } from '../../api';
import { PageHeader, PageShell, Spinner } from './primitives';
import { KIND_LABEL as CARE_LOOP_KIND_LABEL } from '../../lib/command-center/dischargePlan';
import { dashboardWS } from '../../lib/dashboard-websocket';
import { useTelephony } from '../../lib/telephony';
import '../../lib/command-center/tokens.css';

const EMPTY_STATE = 'Nothing needs you. Heather has the rest.';

/** Warm brand accents by severity — never saturated traffic-light colors. */
const HIGH = { bg: '#FBE7E0', fg: '#D2553F' };
const WATCH = { bg: '#F8EADB', fg: '#B57A43' };
const NEUTRAL = { bg: '#EAF2FA', fg: '#4E7BA6' };

const HIGH_REASONS = new Set(['emergency_red_flag', 'urgent_red_flag']);
const WATCH_REASONS = new Set([
  'comprehension_gap_after_reteach',
  'coverage_conflict',
  'booking_failed',
  'missed_twice',
  'prior_auth_denied',
  'payer_overdue',
  'loop_overdue',
]);

function reasonTone(reason: string): { bg: string; fg: string } {
  if (HIGH_REASONS.has(reason)) return HIGH;
  if (WATCH_REASONS.has(reason)) return WATCH;
  return NEUTRAL;
}

function readable(value: string): string {
  return value.replace(/[_-]+/g, ' ');
}

/** The app routes on pathname + popstate (no router) — same helper as other command-center pages. */
function navigate(path: string) {
  window.history.pushState({}, '', path);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

const CARD: React.CSSProperties = {
  borderRadius: 14,
  border: '1px solid var(--cc-line, #E6E1DC)',
  background: '#fff',
  padding: 16,
};

function ReasonPill({ reason }: { reason: string }) {
  const tone = reasonTone(reason);
  return (
    <span
      style={{
        display: 'inline-block',
        padding: '2px 9px',
        borderRadius: 999,
        background: tone.bg,
        color: tone.fg,
        fontSize: 10.5,
        fontWeight: 700,
        letterSpacing: '.03em',
        textTransform: 'uppercase',
      }}
    >
      {readable(reason)}
    </span>
  );
}

function PromiseAtRiskPill() {
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        padding: '2px 9px',
        borderRadius: 999,
        background: HIGH.bg,
        color: HIGH.fg,
        fontSize: 10.5,
        fontWeight: 700,
      }}
    >
      <ShieldAlert size={11} aria-hidden /> Promise at risk
    </span>
  );
}

function ActionIcon({ type }: { type: NavigatorQueueAction['type'] }) {
  if (type === 'acknowledge_escalation') return <CheckCircle2 size={14} aria-hidden />;
  if (type === 'complete_pending_item') return <ListChecks size={14} aria-hidden />;
  if (type === 'place_call') return <Phone size={14} aria-hidden />;
  return <UserRound size={14} aria-hidden />;
}

function ApprovalCard({
  approval,
  onApproved,
}: {
  approval: NavigatorQueueResponse['approvals'][number];
  onApproved: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const approve = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      await approveNavigatorAction(approval.id);
      setDone(true);
      onApproved();
    } catch (err) {
      setError(
        err instanceof Error && err.message.includes('409')
          ? 'Already handled. Refreshing.'
          : 'Could not approve. Try again.'
      );
      onApproved();
    } finally {
      setBusy(false);
    }
  }, [approval.id, onApproved]);

  return (
    <div
      style={{
        ...CARD,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 12,
        background: '#F4F1FC',
      }}
    >
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--cc-ink, #2B2A29)' }}>
          {approval.patientLabel}
        </div>
        <div style={{ fontSize: 13, marginTop: 2, color: 'var(--cc-ink, #2B2A29)' }}>
          {approval.summary}
        </div>
        {error && <div style={{ fontSize: 12, marginTop: 4, color: '#D2553F' }}>{error}</div>}
      </div>
      <button
        type="button"
        onClick={() => void approve()}
        disabled={busy || done}
        style={{
          flexShrink: 0,
          padding: '8px 16px',
          borderRadius: 999,
          border: '1px solid var(--cc-sky-deep, #4E7BA6)',
          background: done ? '#E5F0EA' : '#fff',
          color: done ? '#4E8C73' : '#4E7BA6',
          fontSize: 13,
          fontWeight: 600,
          cursor: busy || done ? 'default' : 'pointer',
        }}
      >
        {done ? 'Approved' : busy ? 'Approving…' : 'Approve'}
      </button>
    </div>
  );
}

function HandoffRow({
  row,
  onChanged,
}: {
  row: NavigatorQueueRow;
  onChanged: () => void;
}) {
  const [busyAction, setBusyAction] = useState<string | null>(null);
  // Phone off for this site (TELEPHONY=off, WCM Phase I): "Place call" is greyed out.
  const telephony = useTelephony();
  const [error, setError] = useState<string | null>(null);

  const runAction = useCallback(
    async (action: NavigatorQueueAction) => {
      setError(null);
      if (action.type === 'open_patient') {
        navigate(`/clinician-dashboard/patient/${row.patientId}`);
        return;
      }
      setBusyAction(action.type);
      try {
        if (action.type === 'acknowledge_escalation' && row.refType === 'escalation' && row.refId) {
          await api.markEscalationReviewed(row.refId);
        } else if (action.type === 'complete_pending_item' && row.refType === 'pending_item' && row.refId) {
          await completePendingItem(row.refId);
        } else if (action.type === 'place_call') {
          await initiateCall(row.patientId);
        }
        onChanged();
      } catch {
        setError('Could not complete that action. Try again.');
      } finally {
        setBusyAction(null);
      }
    },
    [row, onChanged]
  );

  return (
    <li style={{ ...CARD, listStyle: 'none' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
        <span style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--cc-ink, #2B2A29)' }}>
          {row.patientLabel}
        </span>
        <ReasonPill reason={row.reason} />
        {row.promiseAtRisk && <PromiseAtRiskPill />}
        {row.slaRemainingMinutes != null && (
          <span
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              fontSize: 11.5,
              color: '#7A7370',
            }}
          >
            <Clock size={12} aria-hidden /> {row.slaRemainingMinutes} min left
          </span>
        )}
      </div>

      <div style={{ marginTop: 8, fontSize: 13, lineHeight: 1.5, color: 'var(--cc-ink, #2B2A29)' }}>
        <strong style={{ fontWeight: 600 }}>Proposed:</strong> {row.proposedAction}
      </div>

      {row.loop && (
        <div style={{ marginTop: 8 }}>
          <div style={{ fontSize: 12.5, color: 'var(--cc-ink, #2B2A29)' }}>
            <strong style={{ fontWeight: 600 }}>Discharge plan:</strong> {row.loop.title}{' '}
            <span style={{ color: '#7A7370' }}>· {CARE_LOOP_KIND_LABEL[row.loop.kind as keyof typeof CARE_LOOP_KIND_LABEL] ?? readable(row.loop.kind)}</span>
          </div>
          {row.loop.attemptLog.length > 0 && (
            <ul style={{ margin: '3px 0 0', paddingLeft: 16 }}>
              {row.loop.attemptLog.map((attempt, index) => (
                <li key={`${attempt.at}-${index}`} style={{ fontSize: 12, lineHeight: 1.5, color: '#7A7370' }}>
                  {attempt.text}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {row.heatherAlreadyDid.length > 0 && (
        <div style={{ marginTop: 8 }}>
          <div className="cc-eyebrow" style={{ fontSize: 10.5 }}>
            Heather already did
          </div>
          <ul style={{ margin: '3px 0 0', paddingLeft: 16 }}>
            {row.heatherAlreadyDid.map((item, index) => (
              <li key={index} style={{ fontSize: 12.5, lineHeight: 1.5, color: 'var(--cc-ink, #2B2A29)' }}>
                {item.summary}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div style={{ marginTop: 8, fontSize: 12, color: '#7A7370' }}>{row.promiseState}</div>

      {error && <div style={{ marginTop: 6, fontSize: 12, color: '#D2553F' }}>{error}</div>}

      <div style={{ marginTop: 10, display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        {row.actions.map((action) => {
          return (
            <button
              key={action.type}
              type="button"
              onClick={() => void runAction(action)}
              disabled={busyAction === action.type || (action.type === 'place_call' && telephony.off)}
              title={action.type === 'place_call' && telephony.off ? telephony.reason ?? undefined : undefined}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                padding: '6px 12px',
                borderRadius: 999,
                border: '1px solid var(--cc-line-strong, #D8D2CB)',
                background: '#fff',
                color: 'var(--cc-ink, #2B2A29)',
                fontSize: 12.5,
                fontWeight: 600,
                cursor: busyAction === action.type ? 'default' : 'pointer',
                opacity: busyAction === action.type ? 0.6 : 1,
              }}
            >
              <ActionIcon type={action.type} /> {action.label}
            </button>
          );
        })}
      </div>
    </li>
  );
}

export default function NavigatorQueue() {
  const [queue, setQueue] = useState<NavigatorQueueResponse | null>(null);
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    fetchNavigatorQueue()
      .then((res) => {
        setQueue(res);
        setError(null);
      })
      .catch(() => setError('The navigator queue is unavailable.'));
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetchNavigatorQueueStatus()
      .then((status) => {
        if (cancelled) return;
        setEnabled(status.enabled);
        if (status.enabled) load();
      })
      .catch(() => {
        if (!cancelled) setEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, [load]);

  useEffect(() => {
    if (!enabled) return undefined;
    const timer = window.setInterval(load, 60_000);
    dashboardWS.connect().catch(() => {
      // polling fallback inside dashboardWS
    });
    const offCreated = dashboardWS.on('escalation:created', load);
    return () => {
      window.clearInterval(timer);
      offCreated();
    };
  }, [enabled, load]);

  const rows = useMemo(() => queue?.rows ?? [], [queue]);

  return (
    <PageShell>
      <PageHeader
        eyebrow="Clinician Dashboard · navigator"
        title="Navigator queue"
        sub={queue?.header.line ?? 'Loading…'}
      />

      {enabled === false && (
        <p style={{ fontSize: 14, color: 'var(--cc-ink-soft, #7A7370)' }}>
          The navigator queue is not available.
        </p>
      )}

      {error && (
        <div
          role="alert"
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            gap: 10,
            padding: '12px 14px',
            borderRadius: 12,
            background: '#FBE7E0',
            color: '#D2553F',
            fontSize: 13,
            lineHeight: 1.55,
          }}
        >
          <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 2 }} aria-hidden />
          <span>{error}</span>
        </div>
      )}

      {enabled && !queue && !error && (
        <div style={{ display: 'flex', justifyContent: 'center', padding: 48 }}>
          <Spinner />
        </div>
      )}

      {enabled && queue && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
          {queue.approvals.length > 0 && (
            <section>
              <div className="cc-eyebrow" style={{ fontSize: 11, display: 'flex', alignItems: 'center', gap: 6 }}>
                <Sparkles size={13} aria-hidden /> Approve
              </div>
              <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 8 }}>
                {queue.approvals.map((approval) => (
                  <ApprovalCard key={approval.id} approval={approval} onApproved={load} />
                ))}
              </div>
            </section>
          )}

          <section>
            {rows.length === 0 ? (
              <div
                style={{
                  ...CARD,
                  textAlign: 'center',
                  padding: 32,
                  color: 'var(--cc-ink-soft, #7A7370)',
                }}
              >
                <CircleAlert
                  size={22}
                  aria-hidden
                  style={{ margin: '0 auto 8px', color: 'var(--cc-sky-deep, #4E7BA6)' }}
                />
                {EMPTY_STATE}
              </div>
            ) : (
              <ul style={{ margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 10 }}>
                {rows.map((row) => (
                  <HandoffRow key={row.id} row={row} onChanged={load} />
                ))}
              </ul>
            )}
          </section>
        </div>
      )}
    </PageShell>
  );
}
