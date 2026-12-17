/**
 * "Stop all outreach" on the patient profile.
 *
 * Admins get the button: every active and paused protocol is cancelled with
 * its scheduled calls and texts, and nothing automated may call, text or
 * schedule the patient until an admin presses "Allow outreach again". The
 * server (POST /api/patients/:id/outreach-stop) enforces admin; the button is
 * only hidden for everyone else.
 *
 * While a stop is open the whole care team sees the status card, so nobody
 * wonders why Heather is not calling. `onStatusChange` lets the profile turn
 * its call and message buttons off while outreach is stopped.
 */
import { useCallback, useEffect, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { motion } from 'framer-motion';
import { OctagonX, PlayCircle, X } from 'lucide-react';
import { api, type PatientOutreachStopView } from '../../api';
import { ActionButton } from './primitives';
import {
  OUTREACH_STOP_REASON_MAX,
  displayName,
  stopResultMessage,
  stoppedByLine,
  stoppedExplanation,
} from '../../lib/command-center/outreachStop';

/** Same check as App.tsx (`user?.role === 'admin'`), read from the stored user. */
function isStoredUserAdmin(): boolean {
  try {
    const user = JSON.parse(localStorage.getItem('user') || '{}') as { role?: string };
    return user.role === 'admin';
  } catch {
    return false;
  }
}

type Dialog = null | 'stop' | 'resume';

export default function OutreachStopControl({
  patientId,
  firstName,
  onStatusChange,
  onChanged,
  portalStyle,
}: {
  patientId: string;
  firstName?: string | null;
  /** Called with true while outreach is stopped, false otherwise. */
  onStatusChange?: (stopped: boolean) => void;
  /** A one-line message after a stop or resume (the profile's toast). */
  onChanged?: (message: string) => void;
  /** Token overrides the profile page applies to its portals. */
  portalStyle?: CSSProperties;
}) {
  const [isAdmin] = useState(isStoredUserAdmin);
  const [stop, setStop] = useState<PatientOutreachStopView | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [reason, setReason] = useState('');
  const [understood, setUnderstood] = useState(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const name = displayName(firstName);

  const load = useCallback(() => {
    api
      .getPatientOutreachStop(patientId)
      .then((result) => setStop(result.stop))
      .catch(() => setStop(null))
      .finally(() => setLoaded(true));
  }, [patientId]);

  useEffect(() => {
    setLoaded(false);
    load();
  }, [load]);

  useEffect(() => {
    if (loaded) onStatusChange?.(stop !== null);
  }, [loaded, stop, onStatusChange]);

  useEffect(() => {
    if (!dialog) return;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = '';
    };
  }, [dialog]);

  const open = (which: Exclude<Dialog, null>) => {
    setReason('');
    setUnderstood(false);
    setError(null);
    setDialog(which);
  };

  const close = () => {
    if (running) return;
    setDialog(null);
    setError(null);
  };

  const submit = async () => {
    if (running) return;
    if (dialog === 'stop' && !understood) return;
    setRunning(true);
    setError(null);
    try {
      if (dialog === 'stop') {
        const result = await api.stopPatientOutreach(patientId, reason);
        setStop(result.stop);
        onChanged?.(stopResultMessage(result, firstName));
      } else {
        await api.resumePatientOutreach(patientId, reason);
        setStop(null);
        onChanged?.(`Outreach allowed again for ${name}. Assign a protocol or restart the journey to start calls again.`);
      }
      setDialog(null);
    } catch (err) {
      setError(
        err instanceof Error && err.message
          ? err.message
          : dialog === 'stop'
            ? 'Outreach could not be stopped. Nothing was changed.'
            : 'Outreach could not be allowed again.'
      );
    } finally {
      setRunning(false);
    }
  };

  if (!loaded) return null;
  if (!stop && !isAdmin) return null;

  return (
    <>
      {stop ? (
        <div
          className="rounded-xl px-3.5 py-3"
          style={{ background: 'var(--cc-red-bg)', border: '1px solid #f5b3a2' }}
          role="status"
        >
          <p className="flex items-center gap-2 text-[13px] font-semibold" style={{ color: 'var(--cc-red)' }}>
            <OctagonX size={15} className="shrink-0" /> Outreach stopped
          </p>
          <p className="mt-1 text-[12.5px] leading-relaxed" style={{ color: '#8c3829' }}>
            {stoppedExplanation(firstName)}
          </p>
          <p className="mt-1 text-[12px]" style={{ color: 'var(--cc-ink-soft)' }}>
            {stoppedByLine(stop)}
            {stop.reason ? ` Reason: ${stop.reason}` : ''}
          </p>
          {isAdmin ? (
            <div className="mt-2.5">
              <ActionButton variant="ghost" onClick={() => open('resume')} full>
                <PlayCircle size={14} /> Allow outreach again
              </ActionButton>
            </div>
          ) : null}
        </div>
      ) : (
        <button
          type="button"
          onClick={() => open('stop')}
          className="inline-flex w-full items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold transition-all hover:-translate-y-0.5 hover:shadow-[var(--cc-shadow-md)] active:translate-y-0"
          style={{ background: 'var(--cc-card)', color: 'var(--cc-red)', border: '1px solid var(--cc-line-strong)' }}
        >
          <OctagonX size={14} /> Stop all outreach
        </button>
      )}

      {dialog &&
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
              aria-labelledby="outreach-stop-title"
              className="cc-card w-full max-w-lg overflow-hidden rounded-[var(--cc-radius)] p-6"
              style={{ background: 'var(--cc-card)', boxShadow: 'var(--cc-shadow-lg)' }}
            >
              <div className="mb-3 flex items-center justify-between gap-3">
                <h3
                  id="outreach-stop-title"
                  className="cc-display min-w-0 truncate"
                  style={{ fontSize: 18, fontWeight: 600 }}
                >
                  {dialog === 'stop' ? `Stop all outreach to ${name}?` : `Allow outreach to ${name} again?`}
                </h3>
                <button
                  type="button"
                  onClick={close}
                  aria-label="Close"
                  className="-mr-1 shrink-0 rounded-full p-1.5 transition-colors hover:bg-black/[.06]"
                >
                  <X size={18} style={{ color: 'var(--cc-ink-soft)' }} />
                </button>
              </div>

              {dialog === 'stop' ? (
                <div className="space-y-2 text-[14px] leading-relaxed" style={{ color: 'var(--cc-ink-soft)' }}>
                  <p>
                    Every active and paused protocol for {name} is cancelled, with all of its scheduled calls and
                    texts. Until an admin allows outreach again, Heather will not call or text {name} or a caregiver
                    of theirs, will not call a clinic on their behalf, and nothing new can be scheduled for them,
                    including callbacks and appointment reminders.
                  </p>
                  <p>
                    If {name} texts or calls in, Heather still answers, and alerts still reach the care team. Nothing
                    is deleted: alerts, tasks, transcripts and messages stay.
                  </p>
                </div>
              ) : (
                <p className="text-[14px] leading-relaxed" style={{ color: 'var(--cc-ink-soft)' }}>
                  Heather may contact {name} again. Nothing the stop cancelled comes back, so no calls or texts are
                  scheduled until you assign a protocol or restart the journey.
                </p>
              )}

              <label
                className="mt-4 block text-[13px] font-semibold"
                style={{ color: 'var(--cc-ink)' }}
                htmlFor="outreach-stop-reason"
              >
                Reason (optional)
              </label>
              <textarea
                id="outreach-stop-reason"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                rows={3}
                maxLength={OUTREACH_STOP_REASON_MAX}
                placeholder={dialog === 'stop' ? 'For example: asked us by phone not to call' : undefined}
                className="mt-1.5 w-full resize-none rounded-xl p-3 text-[14px] leading-relaxed"
                style={{ border: '1px solid var(--cc-line-strong)', background: 'var(--cc-card)' }}
              />

              {dialog === 'stop' ? (
                <label className="mt-3 flex cursor-pointer items-center gap-2 text-[13px]" style={{ color: 'var(--cc-ink)' }}>
                  <input
                    type="checkbox"
                    checked={understood}
                    onChange={(e) => setUnderstood(e.target.checked)}
                    className="h-4 w-4"
                    style={{ accentColor: 'var(--cc-red)' }}
                  />
                  I understand the cancelled protocols do not come back
                </label>
              ) : null}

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
                {dialog === 'stop' ? (
                  <ActionButton variant="danger" onClick={() => void submit()} disabled={!understood || running}>
                    <OctagonX size={14} /> {running ? 'Stopping…' : 'Stop all outreach'}
                  </ActionButton>
                ) : (
                  <ActionButton variant="primary" onClick={() => void submit()} disabled={running}>
                    <PlayCircle size={14} /> {running ? 'Working…' : 'Allow outreach again'}
                  </ActionButton>
                )}
              </div>
            </motion.div>
          </div>,
          document.body
        )}
    </>
  );
}
