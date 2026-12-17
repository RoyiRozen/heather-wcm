/**
 * "Restart journey" on the patient profile (admin only).
 *
 * Puts the patient back to day 0 of their protocol, starting now: current
 * calls and texts are cancelled, open alerts, concerns and the care-team tasks
 * tied to the alerts are closed, and Heather's summaries and memory of earlier
 * calls are deleted. Transcripts, recordings and messages are kept. The server
 * (POST /api/patients/:id/restart-journey) enforces admin; this component is
 * only hidden for everyone else.
 */
import { useCallback, useEffect, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { motion } from 'framer-motion';
import { RotateCcw, X } from 'lucide-react';
import { api, type LatestJourneyRestart } from '../../api';
import { ActionButton } from './primitives';

/** Same check as App.tsx (`user?.role === 'admin'`), read from the stored user. */
function isStoredUserAdmin(): boolean {
  try {
    const user = JSON.parse(localStorage.getItem('user') || '{}') as { role?: string };
    return user.role === 'admin';
  } catch {
    return false;
  }
}

function formatRestartDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });
}

export default function RestartJourneyButton({
  patientId,
  firstName,
  onRestarted,
  portalStyle,
}: {
  patientId: string;
  firstName?: string | null;
  /** Reload the profile's protocol and alert data after a restart. */
  onRestarted?: () => void;
  /** Token overrides the profile page applies to its portals. */
  portalStyle?: CSSProperties;
}) {
  const [isAdmin] = useState(isStoredUserAdmin);
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [understood, setUnderstood] = useState(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [latest, setLatest] = useState<LatestJourneyRestart | null>(null);

  const name = firstName?.trim() || 'this patient';
  const possessive = firstName?.trim() ? `${firstName.trim()}'s` : "this patient's";

  const loadLatest = useCallback(() => {
    api
      .getLatestJourneyRestart(patientId)
      .then((result) => setLatest(result.restart))
      .catch(() => setLatest(null));
  }, [patientId]);

  useEffect(() => {
    if (!isAdmin) return;
    setDone(false);
    loadLatest();
  }, [isAdmin, loadLatest]);

  useEffect(() => {
    if (!open) return;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = '';
    };
  }, [open]);

  if (!isAdmin) return null;

  const close = () => {
    if (running) return;
    setOpen(false);
    setError(null);
  };

  const openModal = () => {
    setReason('');
    setUnderstood(false);
    setError(null);
    setDone(false);
    setOpen(true);
  };

  const submit = async () => {
    if (!understood || running) return;
    setRunning(true);
    setError(null);
    try {
      await api.restartPatientJourney(patientId, reason);
      setOpen(false);
      setDone(true);
      loadLatest();
      onRestarted?.();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'The journey could not be restarted.');
    } finally {
      setRunning(false);
    }
  };

  return (
    <>
      <button
        type="button"
        onClick={openModal}
        className="inline-flex w-full items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold transition-all hover:-translate-y-0.5 hover:shadow-[var(--cc-shadow-md)] active:translate-y-0"
        style={{ background: 'var(--cc-card)', color: 'var(--cc-red)', border: '1px solid var(--cc-line-strong)' }}
      >
        <RotateCcw size={14} /> Restart journey
      </button>
      {done ? (
        <p className="text-[12px] font-medium" style={{ color: 'var(--cc-green)' }} role="status">
          Journey restarted. Day 0 starts now.
        </p>
      ) : null}
      {latest ? (
        <p className="text-[12px]" style={{ color: 'var(--cc-ink-faint)' }}>
          Journey restarted on {formatRestartDate(latest.at)}
          {latest.byName ? ` by ${latest.byName}` : ''}
        </p>
      ) : null}

      {open &&
        createPortal(
          <div
            className="cc-portal fixed inset-0 z-[999] flex items-end justify-center p-4 sm:items-center backdrop-blur-sm"
            style={{ ...portalStyle, background: 'rgba(31,43,55,0.45)' }}
            onClick={close}
          >
            <motion.div
              initial={{ opacity: 0, y: 24 }}
              animate={{ opacity: 1, y: 0 }}
              onClick={(e) => e.stopPropagation()}
              role="dialog"
              aria-modal="true"
              aria-labelledby="restart-journey-title"
              className="cc-card w-full max-w-lg overflow-hidden rounded-[var(--cc-radius)] p-6"
              style={{ background: 'var(--cc-card)', boxShadow: 'var(--cc-shadow-lg)' }}
            >
              <div className="mb-3 flex items-center justify-between gap-3">
                <h3
                  id="restart-journey-title"
                  className="cc-display min-w-0 truncate"
                  style={{ fontSize: 18, fontWeight: 600 }}
                >
                  Restart {possessive} journey?
                </h3>
                <button
                  type="button"
                  onClick={close}
                  aria-label="Close restart journey"
                  className="-mr-1 shrink-0 rounded-full p-1.5 transition-colors hover:bg-black/[.06]"
                >
                  <X size={18} style={{ color: 'var(--cc-ink-soft)' }} />
                </button>
              </div>
              <p className="text-[14px] leading-relaxed" style={{ color: 'var(--cc-ink-soft)' }}>
                This puts {name} back to day 0 of their protocol, starting now. Their current calls and texts are
                cancelled, open alerts and the care-team tasks tied to them are closed, as are open concerns, and the
                protocol starts over as if they were just enrolled. Heather's call summaries and her memory of earlier calls are
                deleted, so the Patient summary starts empty and her next call starts fresh. Transcripts, recordings
                and messages are kept.
              </p>

              <label className="mt-4 block text-[13px] font-semibold" style={{ color: 'var(--cc-ink)' }} htmlFor="restart-journey-reason">
                Reason (optional)
              </label>
              <textarea
                id="restart-journey-reason"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                rows={3}
                maxLength={500}
                className="mt-1.5 w-full resize-none rounded-xl p-3 text-[14px] leading-relaxed"
                style={{ border: '1px solid var(--cc-line-strong)', background: 'var(--cc-card)' }}
              />

              <label className="mt-3 flex cursor-pointer items-center gap-2 text-[13px]" style={{ color: 'var(--cc-ink)' }}>
                <input
                  type="checkbox"
                  checked={understood}
                  onChange={(e) => setUnderstood(e.target.checked)}
                  className="h-4 w-4"
                  style={{ accentColor: 'var(--cc-red)' }}
                />
                I understand this cannot be undone
              </label>

              {error ? (
                <p
                  role="alert"
                  className="mt-3 rounded-xl px-3 py-2 text-[13px]"
                  style={{ background: 'var(--cc-red-bg)', color: 'var(--cc-red)' }}
                >
                  {error}
                </p>
              ) : null}

              <div className="mt-5 flex justify-end gap-2">
                <ActionButton variant="ghost" onClick={close} disabled={running}>
                  Cancel
                </ActionButton>
                <ActionButton variant="danger" onClick={() => void submit()} disabled={!understood || running}>
                  <RotateCcw size={14} /> {running ? 'Restarting…' : 'Restart journey'}
                </ActionButton>
              </div>
            </motion.div>
          </div>,
          document.body
        )}
    </>
  );
}
