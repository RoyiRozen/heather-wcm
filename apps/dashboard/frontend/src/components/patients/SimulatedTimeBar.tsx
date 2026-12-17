/**
 * Simulated-time control, pinned to the top of the patient profile (dev only).
 *
 * Enables the per-patient simulated clock (devPatientTimeOverrides) so
 * time-dependent flows — the scheduled HF protocol calls — can be tested by
 * fast-forwarding instead of waiting real days. Quick-jump buttons move the
 * clock; "Run due now" fires the patient's now-due touchpoints AS OF the
 * simulated time via the dev-guarded tick. Never rendered in WCM/pilot builds
 * (the profile page gates the import), and every endpoint it calls requires a
 * dev user server-side.
 *
 * ED test patients (positively marked test data with an ED arm) also get the
 * tester controls (ED session fix P0-7): "Start teach-back" / "Run teach-back
 * again" rings the phone with the in-ED session now, and "Start over" opens a
 * fresh copy of the patient from the ED session while this one's calls, texts
 * and ratings are kept. The server refuses both for anything but a test patient.
 */
import { useCallback, useEffect, useState } from 'react';
import {
  Clock,
  FastForward,
  Rewind,
  Play,
  RotateCcw,
  CalendarClock,
  PhoneCall,
  CopyPlus,
  SkipForward,
} from 'lucide-react';
import { api, type DevPatientTestControls } from '../../api';
import { describeSimTick } from '../../lib/sim-time-message';

/** Exact wording from the ED session plan (P0-7). */
const START_OVER_CONFIRM =
  "This starts a new copy of this test patient from the ED session. This patient's calls, texts and ratings are kept. Continue?";

/** Same gate the Test Lab uses: dev/admin/technical only. */
const canUse = () => {
  try {
    const user = JSON.parse(localStorage.getItem('user') || '{}');
    return ['admin', 'developer', 'dev'].includes(user.role) || user.professionalRole === 'technical_team';
  } catch {
    return false;
  }
};

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

function formatWhen(iso: string | null): string {
  if (!iso) return 'n/a';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'n/a';
  return d.toLocaleString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function formatDrift(simIso: string | null, realIso: string | null): string | null {
  if (!simIso || !realIso) return null;
  const delta = new Date(simIso).getTime() - new Date(realIso).getTime();
  if (!Number.isFinite(delta) || Math.abs(delta) < 60_000) return null;
  const ahead = delta > 0;
  const mins = Math.round(Math.abs(delta) / 60_000);
  const days = Math.floor(mins / (60 * 24));
  const hours = Math.floor((mins - days * 60 * 24) / 60);
  const parts = [days && `${days}d`, hours && `${hours}h`].filter(Boolean).join(' ') || `${mins}m`;
  return `${parts} ${ahead ? 'ahead of' : 'behind'} real time`;
}

export default function SimulatedTimeBar({ patientId }: { patientId: string }) {
  const [allowed] = useState(canUse);
  const [simulatedNow, setSimulatedNow] = useState<string | null>(null);
  const [realNow, setRealNow] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [testControls, setTestControls] = useState<DevPatientTestControls | null>(null);

  const load = useCallback(async () => {
    try {
      const state = await api.getDevPatientTimeTravelState(patientId);
      setSimulatedNow(state.simulatedNow ?? null);
      setRealNow(state.realNow ?? null);
      setTestControls(state.testControls ?? null);
    } catch {
      /* dev tools unavailable on this build/env — the bar simply stays idle. */
    }
  }, [patientId]);

  useEffect(() => {
    if (allowed) void load();
  }, [allowed, load]);

  if (!allowed) return null;

  const enabled = Boolean(simulatedNow);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setMessage(null);
    try {
      await fn();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Simulated-time action failed');
    } finally {
      setBusy(false);
    }
  };

  const enable = () =>
    run(async () => {
      await api.setDevPatientClock(patientId, new Date().toISOString());
      await load();
      setMessage('Simulated time enabled. The clock is frozen at now. Jump forward to test scheduled calls.');
    });

  const reset = () =>
    run(async () => {
      await api.resetDevPatientClock(patientId);
      await load();
      setMessage('Back on real time.');
    });

  const advance = (deltaMs: number, label: string) =>
    run(async () => {
      const res = await api.advanceDevPatientClock(patientId, { deltaMs });
      setSimulatedNow(res.simulatedNow);
      setRealNow(res.realNow);
      setMessage(
        deltaMs < 0
          ? `Rewound ${label}.`
          : `Jumped ${label}. Run due calls to fire anything now scheduled.`
      );
    });

  const jumpToNext = () =>
    run(async () => {
      const res = await api.advanceDevPatientClock(patientId, { toNextEvent: true });
      setSimulatedNow(res.simulatedNow);
      setRealNow(res.realNow);
      setMessage(res.message ?? 'Jumped to the next scheduled call. Run due calls to fire it.');
    });

  const tick = () =>
    run(async () => {
      const res = await api.tickDevPatientClock(patientId);
      setSimulatedNow(res.simulatedNow);
      setRealNow(res.realNow);
      if (res.dueCount === 0) {
        setMessage('Nothing due at the simulated time yet. Jump further forward.');
      } else {
        setMessage(describeSimTick(res));
      }
    });

  // "Next call" then "Run due calls" in one tap.
  const runNextContact = () =>
    run(async () => {
      const jump = await api.advanceDevPatientClock(patientId, { toNextEvent: true });
      setSimulatedNow(jump.simulatedNow);
      setRealNow(jump.realNow);
      if (jump.message) {
        setMessage(jump.message);
        return;
      }
      const res = await api.tickDevPatientClock(patientId);
      setMessage(res.dueCount === 0 ? 'Nothing came due at the next scheduled time.' : describeSimTick(res));
    });

  const edControls = Boolean(testControls?.resettable && testControls.edArmPresetKey);
  const teachBackLabel = testControls?.teachBack === 'ran' ? 'Run teach-back again' : 'Start teach-back';

  const restartTeachBack = () =>
    run(async () => {
      await api.restartDevTeachBack(patientId);
      await load();
      setMessage('Calling now. The phone should ring with the in-ED teach-back.');
    });

  const startOver = () => {
    if (!window.confirm(START_OVER_CONFIRM)) return;
    void run(async () => {
      const res = await api.startOverDevTestPatient(patientId);
      window.history.pushState({}, '', `/clinician-dashboard/patient/${res.newPatientId}`);
      setMessage(`Started over as run ${res.runNumber}. Press Start teach-back when the phone is ready.`);
    });
  };

  const drift = formatDrift(simulatedNow, realNow);

  return (
    <div
      className="cc-card mb-5 px-4 py-3 sm:px-5"
      style={{ borderColor: enabled ? 'var(--cc-sky-deep)' : 'var(--cc-line)' }}
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
        <div className="flex items-center gap-2">
          <span
            className="flex h-8 w-8 items-center justify-center rounded-full"
            style={{
              background: enabled ? 'rgba(167,207,242,0.30)' : 'var(--cc-surface-2, rgba(0,0,0,0.04))',
              color: enabled ? 'var(--cc-sky-deep)' : 'var(--cc-ink-faint)',
            }}
          >
            <Clock size={16} aria-hidden />
          </span>
          <div className="leading-tight">
            <div className="text-xs font-semibold" style={{ color: 'var(--cc-ink-soft)' }}>
              Simulated time {enabled ? '' : '(off)'}
            </div>
            <div className="text-sm font-semibold tabular-nums" style={{ color: 'var(--cc-ink)' }}>
              {enabled ? formatWhen(simulatedNow) : formatWhen(realNow)}
              {drift ? (
                <span className="ml-2 text-xs font-medium" style={{ color: 'var(--cc-sky-deep)' }}>
                  · {drift}
                </span>
              ) : null}
            </div>
          </div>
        </div>

        <div className="ml-auto flex flex-wrap items-center gap-2">
          {!enabled ? (
            <button
              type="button"
              disabled={busy}
              onClick={enable}
              className="inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-sm font-semibold transition disabled:opacity-50"
              style={{ background: 'var(--cc-sky-deep)', color: '#fff' }}
            >
              <Clock size={15} aria-hidden /> Use simulated time
            </button>
          ) : (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => advance(-DAY_MS, '1 day')}
                className="inline-flex items-center gap-1.5 rounded-xl border px-3 py-2 text-sm font-semibold transition disabled:opacity-50"
                style={{ borderColor: 'var(--cc-line-strong)', color: 'var(--cc-ink)' }}
              >
                <Rewind size={15} aria-hidden /> −1d
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => advance(-HOUR_MS, '1 hour')}
                className="inline-flex items-center gap-1.5 rounded-xl border px-3 py-2 text-sm font-semibold transition disabled:opacity-50"
                style={{ borderColor: 'var(--cc-line-strong)', color: 'var(--cc-ink)' }}
              >
                <Rewind size={15} aria-hidden /> −1h
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => advance(HOUR_MS, '1 hour')}
                className="inline-flex items-center gap-1.5 rounded-xl border px-3 py-2 text-sm font-semibold transition disabled:opacity-50"
                style={{ borderColor: 'var(--cc-line-strong)', color: 'var(--cc-ink)' }}
              >
                <FastForward size={15} aria-hidden /> +1h
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => advance(DAY_MS, '1 day')}
                className="inline-flex items-center gap-1.5 rounded-xl border px-3 py-2 text-sm font-semibold transition disabled:opacity-50"
                style={{ borderColor: 'var(--cc-line-strong)', color: 'var(--cc-ink)' }}
              >
                <FastForward size={15} aria-hidden /> +1d
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={jumpToNext}
                className="inline-flex items-center gap-1.5 rounded-xl border px-3 py-2 text-sm font-semibold transition disabled:opacity-50"
                style={{ borderColor: 'var(--cc-line-strong)', color: 'var(--cc-ink)' }}
              >
                <CalendarClock size={15} aria-hidden /> Next call
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={tick}
                className="inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-sm font-semibold transition disabled:opacity-50"
                style={{ background: '#D2553F', color: '#fff' }}
              >
                <Play size={15} aria-hidden /> Run due calls
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={reset}
                className="inline-flex items-center gap-1.5 rounded-xl border px-3 py-2 text-sm font-semibold transition disabled:opacity-50"
                style={{ borderColor: 'var(--cc-line-strong)', color: 'var(--cc-ink-soft)' }}
              >
                <RotateCcw size={15} aria-hidden /> Real time
              </button>
            </>
          )}
        </div>
      </div>

      {edControls ? (
        <div
          className="mt-3 flex flex-wrap items-center gap-2 border-t pt-3"
          style={{ borderColor: 'var(--cc-line)' }}
        >
          <span
            className="rounded-full px-2.5 py-1 text-xs font-semibold"
            style={{ background: 'rgba(167,207,242,0.30)', color: 'var(--cc-sky-deep)' }}
          >
            ED test patient
          </span>
          <div className="ml-auto flex flex-wrap items-center gap-2">
            {testControls?.teachBack !== 'none' ? (
              <button
                type="button"
                disabled={busy}
                onClick={restartTeachBack}
                className="inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-sm font-semibold transition disabled:opacity-50"
                style={{ background: 'var(--cc-sky-deep)', color: '#fff' }}
              >
                <PhoneCall size={15} aria-hidden /> {teachBackLabel}
              </button>
            ) : null}
            {enabled ? (
              <button
                type="button"
                disabled={busy}
                onClick={runNextContact}
                className="inline-flex items-center gap-1.5 rounded-xl border px-3 py-2 text-sm font-semibold transition disabled:opacity-50"
                style={{ borderColor: 'var(--cc-line-strong)', color: 'var(--cc-ink)' }}
              >
                <SkipForward size={15} aria-hidden /> Run next contact
              </button>
            ) : null}
            <button
              type="button"
              disabled={busy}
              onClick={startOver}
              className="inline-flex items-center gap-1.5 rounded-xl border px-3 py-2 text-sm font-semibold transition disabled:opacity-50"
              style={{ borderColor: 'var(--cc-line-strong)', color: 'var(--cc-ink)' }}
            >
              <CopyPlus size={15} aria-hidden /> Start over
            </button>
          </div>
        </div>
      ) : null}

      {message ? (
        <p className="mt-2 text-xs" style={{ color: 'var(--cc-ink-soft)' }}>
          {message}
        </p>
      ) : null}
    </div>
  );
}
