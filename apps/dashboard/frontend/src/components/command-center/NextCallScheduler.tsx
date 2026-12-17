/**
 * NextCallScheduler — surfaces the adaptive outreach schedule (call cadence +
 * retry) for one patient and lets a nurse adjust when Heather's next call goes
 * out.
 *
 * Self-contained: pass a patientId and it fetches the patient's active
 * protocol(s), derives the next pending touchpoint across them, and shows:
 *   • Next call            ← earliest pending scheduled touchpoint (time + channel)
 *   • Cadence              ← protocol name + remaining pending touchpoints
 *   • Retry                ← attemptNumber vs the protocol's max_attempts policy
 *   • Upcoming             ← the next few scheduled touchpoints
 *
 * Adjust controls reuse the existing touchpoint endpoints (no new backend):
 *   • Reschedule  → rescheduleTouchpoint  (PATCH …/reschedule)
 *   • Call now    → executeTouchpoint     (POST  …/execute)
 *   • Skip        → skipTouchpoint        (PATCH …/skip)
 *
 * Styling follows the command-center brand tokens (Poppins, warm status colors,
 * no changing-colored left strokes) per CLAUDE.md.
 */
import { useEffect, useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import {
  CalendarClock,
  ChevronRight,
  Phone,
  MessageSquare,
  Play,
  CalendarOff,
  RotateCcw,
  Repeat,
  AlertTriangle,
} from 'lucide-react';
import {
  getPatientProtocols,
  rescheduleTouchpoint,
  executeTouchpoint,
  skipTouchpoint,
  type PatientProtocol,
  type ScheduledProtocolTouchpoint,
} from '../../api';
import '../../lib/command-center/tokens.css';

type PendingTouchpoint = ScheduledProtocolTouchpoint & { protocol: PatientProtocol };

function fmtDateTime(value?: string | null): string {
  if (!value) return 'n/a';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return 'n/a';
  return d.toLocaleString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

/** Relative "in 3h" / "2d ago" label for the next-call time. */
function relTime(value?: string | null): string {
  if (!value) return '';
  const diffMs = new Date(value).getTime() - Date.now();
  const past = diffMs < 0;
  const mins = Math.round(Math.abs(diffMs) / 60000);
  let label: string;
  if (mins < 60) label = `${Math.max(1, mins)}m`;
  else if (mins < 1440) label = `${Math.round(mins / 60)}h`;
  else label = `${Math.round(mins / 1440)}d`;
  return past ? `${label} overdue` : `in ${label}`;
}

/** ISO → value for <input type="datetime-local"> in the user's local zone. */
function toLocalInputValue(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function ChannelIcon({ channel, size = 14 }: { channel?: string; size?: number }) {
  return channel === 'sms' ? <MessageSquare size={size} /> : <Phone size={size} />;
}

/** channel/purpose live on the materialized definitionSnapshot for raw scheduled
 *  rows; fall back to the top-level fields, then sensible defaults. */
function tpChannel(tp: ScheduledProtocolTouchpoint): 'call' | 'sms' {
  return tp.definitionSnapshot?.channel || tp.channel || 'call';
}
function tpPurpose(tp: ScheduledProtocolTouchpoint): string {
  return (tp.definitionSnapshot?.purpose || tp.purpose || '').replace(/_/g, ' ');
}

function Section({ icon, title, children }: { icon: React.ReactNode; title: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="mb-2 flex items-center gap-2">
        {icon}
        <h4 className="cc-eyebrow" style={{ margin: 0 }}>{title}</h4>
      </div>
      {children}
    </div>
  );
}

export default function NextCallScheduler({
  patientId,
  collapsibleId,
}: {
  patientId: string;
  collapsibleId?: string;
}) {
  const [protocols, setProtocols] = useState<PatientProtocol[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [draftWhen, setDraftWhen] = useState('');
  const [reloadToken, setReloadToken] = useState(0);

  const collKey = collapsibleId ? `cc-panel-${collapsibleId}` : null;
  const [collOpen, setCollOpen] = useState(() =>
    collKey ? localStorage.getItem(collKey) !== 'false' : true
  );
  const toggleColl = () => {
    if (!collKey) return;
    const next = !collOpen;
    setCollOpen(next);
    localStorage.setItem(collKey, String(next));
  };

  useEffect(() => {
    let active = true;
    setLoading(true);
    getPatientProtocols(patientId, 'active')
      .then((p) => active && setProtocols(p))
      .catch((err) => console.error('NextCallScheduler load failed', err))
      .finally(() => active && setLoading(false));
    return () => {
      active = false;
    };
  }, [patientId, reloadToken]);

  const pending = useMemo<PendingTouchpoint[]>(
    () =>
      protocols
        .flatMap((pr) =>
          (pr.touchpoints || [])
            .filter((tp) => tp.status === 'pending')
            .map((tp) => ({ ...tp, protocol: pr }))
        )
        .sort((a, b) => new Date(a.scheduledAt).getTime() - new Date(b.scheduledAt).getTime()),
    [protocols]
  );

  const next = pending[0];
  const upcoming = pending.slice(1, 4);

  const flash = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 3000);
  };

  const runAction = async (id: string, fn: () => Promise<unknown>, okMsg: string, failMsg: string) => {
    if (busy) return;
    setBusy(id);
    try {
      await fn();
      flash(okMsg);
      setEditing(false);
      setReloadToken((t) => t + 1);
    } catch {
      flash(failMsg);
    } finally {
      setBusy(null);
    }
  };

  const openEditor = () => {
    if (!next) return;
    setDraftWhen(toLocalInputValue(next.scheduledAt));
    setEditing(true);
  };

  const saveReschedule = () => {
    if (!next || !draftWhen) return;
    const iso = new Date(draftWhen).toISOString();
    void runAction(
      'reschedule',
      () => rescheduleTouchpoint(next.id, iso),
      'Next call rescheduled.',
      'Could not reschedule.'
    );
  };

  // Retry policy from the protocol's adaptive escalation rules.
  const rules = next?.protocol.template?.escalationRules;
  const maxAttempts = rules?.max_attempts;
  const attempt = next?.attemptNumber ?? 1;
  const isRetry = attempt > 1;

  return (
    <motion.div
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.4, ease: [0.22, 1, 0.36, 1] }}
      className="cc-card p-5"
    >
      {/* Header */}
      <div
        className={`flex items-center justify-between gap-3 ${collOpen ? 'mb-4' : ''}`}
        style={collapsibleId ? { cursor: 'pointer', userSelect: 'none' } : undefined}
        onClick={collapsibleId ? toggleColl : undefined}
        role={collapsibleId ? 'button' : undefined}
        aria-expanded={collapsibleId ? collOpen : undefined}
      >
        <div className="flex items-center gap-2">
          <CalendarClock size={16} style={{ color: 'var(--cc-sky-deep)' }} />
          <h3 className="cc-display" style={{ fontSize: 17, fontWeight: 600 }}>Next call &amp; cadence</h3>
        </div>
        <div className="flex items-center gap-2">
          {!loading && next && (
            <span
              className="inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold"
              style={{ color: 'var(--cc-sky-deep)', background: 'rgba(167,207,242,0.28)' }}
            >
              <ChannelIcon channel={tpChannel(next)} size={12} /> {relTime(next.scheduledAt)}
            </span>
          )}
          {collapsibleId && (
            <ChevronRight
              size={16}
              style={{
                color: 'var(--cc-ink-faint)',
                transform: collOpen ? 'rotate(90deg)' : 'rotate(0deg)',
                transition: 'transform 0.2s ease',
                flexShrink: 0,
              }}
            />
          )}
        </div>
      </div>

      <AnimatePresence initial={false}>
        {collOpen && (
          <motion.div
            key="body"
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
            style={{ overflow: 'hidden' }}
          >
            {loading ? (
              <div className="cc-skel h-16 rounded-xl" role="status" aria-label="Loading schedule" />
            ) : !next ? (
              <div className="flex flex-col gap-1.5">
                <p className="text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
                  No automated calls scheduled. There’s no active protocol with a pending touchpoint for this patient.
                </p>
              </div>
            ) : (
              <div className="flex flex-col gap-5">
                {/* Next call */}
                <Section icon={<Phone size={14} style={{ color: 'var(--cc-sky-deep)' }} />} title="Next call">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="text-sm font-semibold" style={{ color: 'var(--cc-ink)' }}>
                      {fmtDateTime(next.scheduledAt)}
                    </span>
                    <span
                      className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium"
                      style={{ background: 'var(--cc-paper-2)', color: 'var(--cc-ink-soft)' }}
                    >
                      <ChannelIcon channel={tpChannel(next)} size={11} /> {tpChannel(next) === 'sms' ? 'SMS' : 'Call'}
                    </span>
                    <span className="text-xs" style={{ color: 'var(--cc-ink-soft)' }}>
                      {relTime(next.scheduledAt)}
                    </span>
                  </div>
                  {tpPurpose(next) && (
                    <p className="mt-0.5 text-xs" style={{ color: 'var(--cc-ink-soft)' }}>
                      {tpPurpose(next)}
                    </p>
                  )}
                  {next.isBlocked && (
                    <p className="mt-1 inline-flex items-center gap-1 text-xs font-medium" style={{ color: 'var(--cc-amber)' }}>
                      <AlertTriangle size={12} /> Waiting: {(next.blockedReason || 'dependency').replace(/_/g, ' ')}
                    </p>
                  )}

                  {/* Adjust controls */}
                  {editing ? (
                    <div className="mt-3 flex flex-wrap items-end gap-2">
                      <label className="flex flex-col gap-1">
                        <span className="cc-eyebrow">New time</span>
                        <input
                          type="datetime-local"
                          value={draftWhen}
                          onChange={(e) => setDraftWhen(e.target.value)}
                          className="rounded-lg px-2.5 py-1.5 text-sm outline-none"
                          style={{ border: '1px solid var(--cc-line-strong)', background: 'var(--cc-paper)', color: 'var(--cc-ink)' }}
                        />
                      </label>
                      <button
                        onClick={saveReschedule}
                        disabled={busy === 'reschedule' || !draftWhen}
                        className="rounded-lg px-3 py-1.5 text-sm font-semibold text-white disabled:opacity-50"
                        style={{ background: 'var(--cc-sky-deep)' }}
                      >
                        {busy === 'reschedule' ? 'Saving…' : 'Save'}
                      </button>
                      <button
                        onClick={() => setEditing(false)}
                        className="rounded-lg px-3 py-1.5 text-sm font-semibold"
                        style={{ background: 'var(--cc-paper-2)', color: 'var(--cc-ink-soft)' }}
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <div className="mt-3 flex flex-wrap gap-2">
                      <SchedulerButton icon={<RotateCcw size={13} />} label="Reschedule" onClick={openEditor} disabled={!!busy} />
                      <SchedulerButton
                        icon={<Play size={13} />}
                        label={busy === 'run' ? 'Starting…' : 'Call now'}
                        onClick={() => runAction('run', () => executeTouchpoint(next.id), 'Heather is reaching out now.', 'Could not start the call.')}
                        disabled={!!busy}
                      />
                      <SchedulerButton
                        icon={<CalendarOff size={13} />}
                        label="Skip"
                        onClick={() => runAction('skip', () => skipTouchpoint(next.id, 'Skipped from dashboard'), 'Next call skipped.', 'Could not skip.')}
                        disabled={!!busy}
                      />
                    </div>
                  )}
                </Section>

                {/* Cadence + Retry, side by side */}
                <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
                  <Section icon={<Repeat size={14} style={{ color: 'var(--cc-lavender-deep)' }} />} title="Cadence">
                    <p className="text-sm font-medium" style={{ color: 'var(--cc-ink)' }}>
                      {next.protocol.template?.name || 'Outreach protocol'}
                    </p>
                    <p className="mt-0.5 text-xs" style={{ color: 'var(--cc-ink-soft)' }}>
                      {pending.length} {pending.length === 1 ? 'call' : 'calls'} remaining
                    </p>
                  </Section>

                  <Section icon={<RotateCcw size={14} style={{ color: 'var(--cc-sky-deep)' }} />} title="Retry">
                    <p className="text-sm font-medium" style={{ color: isRetry ? 'var(--cc-amber)' : 'var(--cc-ink)' }}>
                      Attempt {attempt}{maxAttempts ? ` of ${maxAttempts}` : ''}
                    </p>
                    <p className="mt-0.5 text-xs" style={{ color: 'var(--cc-ink-soft)' }}>
                      {isRetry ? 'Retry after no-answer' : 'First attempt'}
                      {rules?.attempt_window_days ? ` · within ${rules.attempt_window_days}d` : ''}
                    </p>
                  </Section>
                </div>

                {/* Upcoming */}
                {upcoming.length > 0 && (
                  <Section icon={<CalendarClock size={14} style={{ color: 'var(--cc-sky-deep)' }} />} title="Upcoming">
                    <div className="flex flex-col gap-1.5">
                      {upcoming.map((tp) => (
                        <div key={tp.id} className="flex items-center justify-between gap-2 text-xs">
                          <span className="inline-flex items-center gap-1.5" style={{ color: 'var(--cc-ink-soft)' }}>
                            <ChannelIcon channel={tpChannel(tp)} size={11} />
                            {tpPurpose(tp) || (tpChannel(tp) === 'sms' ? 'SMS' : 'Call')}
                          </span>
                          <span className="cc-mono" style={{ color: 'var(--cc-ink-faint)' }}>{fmtDateTime(tp.scheduledAt)}</span>
                        </div>
                      ))}
                    </div>
                  </Section>
                )}
              </div>
            )}

            {toast && (
              <div
                className="mt-4 rounded-lg px-3 py-2 text-sm font-medium"
                style={{ background: 'var(--cc-green-bg)', color: 'var(--cc-green)' }}
              >
                {toast}
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
}

function SchedulerButton({
  icon,
  label,
  onClick,
  disabled,
}: {
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-semibold transition-colors hover:brightness-95 disabled:opacity-50"
      style={{ background: 'var(--cc-paper-2)', color: 'var(--cc-ink)' }}
    >
      {icon} {label}
    </button>
  );
}
