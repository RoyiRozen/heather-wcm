/**
 * "Nurse takes the calls" (FEATURE_NURSE_LIVE_CALLS) on the patient profile.
 *
 * On: when the patient answers a scheduled call they hear a short intro and wait
 * on hold while the organization's nurse line rings; the first nurse to press 1
 * takes the call; no nurse in time = Heather takes it. Self-hiding: renders
 * nothing with the feature off, for non-staff, or on any load error.
 */
import { useCallback, useEffect, useState } from 'react';
import { PhoneForwarded } from 'lucide-react';
import {
  getPatientNurseLine,
  lastCallLine,
  setPatientNurseLine,
  type PatientNurseLine,
} from '../../api/nurse-line';
import { CardHeader } from './primitives';

const SKY_DEEP = '#4E7BA6';
const SAND = '#B57A43';
const SAND_TINT = '#F8EADB';

function Switch({ on, busy, onChange }: { on: boolean; busy: boolean; onChange: (next: boolean) => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label="Nurse takes the calls"
      disabled={busy}
      onClick={() => onChange(!on)}
      className="relative inline-flex h-6 w-11 flex-shrink-0 items-center rounded-full transition-colors disabled:opacity-60"
      style={{ background: on ? SKY_DEEP : '#D5DBE1' }}
    >
      <span
        aria-hidden="true"
        className="inline-block h-5 w-5 rounded-full bg-white transition-transform"
        style={{ transform: on ? 'translateX(22px)' : 'translateX(2px)', boxShadow: '0 1px 2px rgba(0,0,0,0.2)' }}
      />
    </button>
  );
}

export default function NurseLineCard({ patientId, firstName }: { patientId: string; firstName?: string | null }) {
  const [state, setState] = useState<PatientNurseLine | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setState(await getPatientNurseLine(patientId));
    } catch {
      setState(null); // feature off (404), not staff (403), or a failure: hide
    }
  }, [patientId]);

  useEffect(() => {
    void load();
  }, [load]);

  if (!state?.enabled) return null;

  const toggle = async (next: boolean) => {
    setBusy(true);
    setError(null);
    const previous = state;
    setState({ ...state, on: next });
    try {
      await setPatientNurseLine(patientId, next);
    } catch (err) {
      setState(previous);
      setError(err instanceof Error ? err.message : 'Could not change this setting');
    } finally {
      setBusy(false);
    }
  };

  const who = firstName?.trim() || 'the patient';
  const last = lastCallLine(state.lastCall);

  return (
    <section className="cc-card p-5 sm:p-6" aria-label="Nurse takes the calls">
      <CardHeader
        icon={<PhoneForwarded size={16} style={{ color: SKY_DEEP }} aria-hidden="true" />}
        title="Nurse takes the calls"
        action={<Switch on={state.on} busy={busy} onChange={(next) => void toggle(next)} />}
      />
      <p className="mt-2 text-[13px] leading-snug" style={{ color: 'var(--cc-ink-soft)' }}>
        {state.on
          ? `When ${who} answers a scheduled call, your nurse line rings. If no nurse presses 1 within ${state.holdSeconds} seconds, Heather takes the call.`
          : 'Off: Heather makes the scheduled calls. Turn on to have your nurse line take them live.'}
      </p>
      {state.on && !state.orgHasNumbers && (
        <p className="mt-3 rounded-lg px-3 py-2 text-[13px] leading-snug" style={{ background: SAND_TINT, color: SAND }} role="status">
          No nurse numbers are set for this organization yet (Admin, Nurse call line), so Heather takes these calls.
        </p>
      )}
      {last && (
        <p className="mt-3 text-[13px] leading-snug" style={{ color: 'var(--cc-slate)' }}>
          {last}
        </p>
      )}
      {error && (
        <p className="mt-3 text-[13px]" role="alert" style={{ color: '#D2553F' }}>
          {error}
        </p>
      )}
    </section>
  );
}
