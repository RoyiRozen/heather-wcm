/**
 * Admin console → Outreach kill switch (always visible, above the tabs).
 *
 * ONE PRESS: "Stop all calls & texts" sets the global outreach hold — every
 * automated outbound path (protocol touchpoints, manual call-now, campaign
 * interventions, near-term callbacks) refuses to dial or text until an admin
 * presses "Resume all outreach". No confirmation dialog on purpose: the hold is
 * instantly reversible and the panel flips to a loud STOPPED state so an
 * accidental press is obvious and a one-press fix.
 *
 * "Stop for specific patients" hands off to the Protocol controls tab, which
 * has the per-patient list, org scope, and the irreversible cancel.
 */
import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, OctagonX, PlayCircle, Users } from 'lucide-react';
import { apiFetch } from '../../api';

export interface OutreachHold {
  since: string;
  byUserId: string | null;
  byName: string | null;
  reason: string | null;
}

interface Summary {
  active: number;
  paused: number;
  pendingTouchpoints: number;
  hold: OutreachHold | null;
}

const POLL_MS = 60_000;

function formatWhen(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

export default function OutreachKillSwitch({
  onChoosePatients,
  refreshKey = 0,
}: {
  /** Switch the console to the Protocol controls tab (selective stop). */
  onChoosePatients?: () => void;
  /** Bump to force a re-fetch (e.g. after the tab runs a bulk action). */
  refreshKey?: number;
}) {
  const [summary, setSummary] = useState<Summary | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await apiFetch<Summary>('/api/admin/protocol-controls/summary');
      setSummary(res);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load outreach status');
    }
  }, []);

  useEffect(() => {
    void load();
    const id = window.setInterval(() => void load(), POLL_MS);
    return () => window.clearInterval(id);
  }, [load, refreshKey]);

  const stopAll = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await apiFetch<{ hold: OutreachHold; summary: Summary }>('/api/admin/protocol-controls/stop-all', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      setSummary(res.summary);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to stop outreach');
    } finally {
      setBusy(false);
    }
  };

  const resumeAll = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await apiFetch<{ summary: Summary }>('/api/admin/protocol-controls/resume-all', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      setSummary(res.summary);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to resume outreach');
    } finally {
      setBusy(false);
    }
  };

  const hold = summary?.hold ?? null;
  const stopped = hold !== null;
  const active = summary?.active ?? 0;
  const queued = summary?.pendingTouchpoints ?? 0;

  // Running = calm white card with a Sage dot. Stopped = the whole card turns
  // Coral-deep so the hold is unmissable from anywhere on the console.
  const onDark = stopped;

  return (
    <section
      className="cc-card mb-6 p-5 sm:p-6"
      style={
        stopped
          ? { background: 'var(--cc-red)', borderColor: '#b04431', color: '#fff', boxShadow: 'var(--cc-shadow-md)' }
          : undefined
      }
      aria-live="polite"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-8 gap-y-4">
        <div className="min-w-0 flex-1" style={{ flexBasis: 420 }}>
          <div className="flex items-center gap-3">
            {stopped ? (
              <span
                aria-hidden
                className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full"
                style={{ background: 'rgba(255,255,255,0.18)' }}
              >
                <OctagonX size={20} />
              </span>
            ) : (
              <span
                aria-hidden
                className="inline-block h-2.5 w-2.5 shrink-0 rounded-full"
                style={{ background: 'var(--cc-green)', boxShadow: '0 0 0 4px rgba(78,140,115,0.18)' }}
              />
            )}
            <h2
              className="cc-display"
              style={{
                fontSize: stopped ? 20 : 17,
                fontWeight: stopped ? 700 : 600,
                letterSpacing: stopped ? '0.01em' : undefined,
                color: onDark ? '#fff' : 'var(--cc-slate)',
              }}
            >
              {stopped ? 'All outreach is STOPPED' : 'Heather outreach is running'}
            </h2>
          </div>
          <p
            className="mt-2 text-sm leading-relaxed"
            style={{ color: onDark ? 'rgba(255,255,255,0.92)' : 'var(--cc-ink-soft)', maxWidth: '78ch' }}
          >
            {summary === null && !error && 'Checking status…'}
            {summary === null && error && 'Outreach status could not be loaded.'}
            {summary && stopped && hold && (
              <>
                No automated calls or texts go out to any patient. Stopped {formatWhen(hold.since)}
                {hold.byName ? ` by ${hold.byName}` : ''}
                {hold.reason ? ` · ${hold.reason}` : ''}. Press Resume to restart on the normal schedule.
              </>
            )}
            {summary && !stopped && (
              <>
                <span className="cc-mono font-semibold" style={{ color: 'var(--cc-slate)' }}>{active.toLocaleString()}</span> active protocol{active === 1 ? '' : 's'} ·{' '}
                <span className="cc-mono font-semibold" style={{ color: 'var(--cc-slate)' }}>{queued.toLocaleString()}</span> scheduled call
                {queued === 1 ? '' : 's'}/text{queued === 1 ? '' : 's'} queued. One press stops every automated call and text
                for every patient; inbound messages are still answered.
              </>
            )}
          </p>
        </div>

        <div className="flex shrink-0 flex-col items-stretch gap-2">
          {stopped ? (
            <button
              type="button"
              onClick={() => void resumeAll()}
              disabled={busy}
              className="cc-btn"
              style={{ padding: '12px 20px', fontSize: 15, background: '#fff', borderColor: '#fff', color: '#345c4c' }}
            >
              <PlayCircle size={18} />
              {busy ? 'Resuming…' : 'Resume all outreach'}
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void stopAll()}
              // Disabled only while the first status read is in flight. If that read
              // FAILED the switch must still work — stop-all is idempotent, and a
              // kill switch that a flaky status endpoint can grey out is no kill switch.
              disabled={busy || (summary === null && !error)}
              className="cc-btn cc-btn--danger"
              style={{ padding: '12px 20px', fontSize: 15 }}
              title="Immediately stop every automated call and text, for every patient"
            >
              <OctagonX size={18} />
              {busy ? 'Stopping…' : 'Stop all calls & texts'}
            </button>
          )}
          {onChoosePatients && (
            <button
              type="button"
              onClick={onChoosePatients}
              className="cc-btn cc-btn--sm"
              style={
                onDark
                  ? { background: 'transparent', borderColor: 'rgba(255,255,255,0.7)', color: '#fff', padding: '9px 14px' }
                  : { padding: '9px 14px' }
              }
            >
              <Users size={15} />
              Stop for specific patients
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="cc-banner cc-banner--error mt-4" role="alert">
          <AlertTriangle size={17} className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">{error}</span>
        </div>
      )}
    </section>
  );
}
