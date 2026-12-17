/**
 * Admin console → the ED roster gate banner (final clinical safety review R1
 * N-03). Always visible above the outreach switch, like the STOPPED banner:
 * an alert for an emergency department patient pages ONLY that organization's
 * ED roster, so an empty roster means every ED emergency there pages nobody.
 *
 * Shows nothing when every organization with ED patients has someone on its
 * ED roster. The text comes from the server (one rule, ed-roster-gate.ts).
 * API: GET /api/admin/ed-safety/roster-gate (admin only; org names and counts,
 * no patient data). Brand: deepened Coral #D2553F on #FBE7E0, Poppins.
 */
import { useCallback, useEffect, useState } from 'react';
import { Siren } from 'lucide-react';
import { apiFetch } from '../../api';

interface RosterGate {
  ok: boolean;
  orgsWithEdPatients: number;
  missing: Array<{ organizationId: string; name: string | null }>;
  banner: string | null;
}

const POLL_MS = 60_000;

/** Fired by the ED roster card after a save, so the banner re-checks at once. */
export const ED_ROSTER_SAVED_EVENT = 'medcomm:ed-roster-saved';

export default function EdRosterGateBanner({ refreshKey = 0 }: { refreshKey?: number }) {
  const [gate, setGate] = useState<RosterGate | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    try {
      setGate(await apiFetch<RosterGate>('/api/admin/ed-safety/roster-gate'));
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    void load();
    const id = window.setInterval(() => void load(), POLL_MS);
    const onSaved = () => void load();
    window.addEventListener(ED_ROSTER_SAVED_EVENT, onSaved);
    return () => {
      window.clearInterval(id);
      window.removeEventListener(ED_ROSTER_SAVED_EVENT, onSaved);
    };
  }, [load, refreshKey]);

  const goToRoster = () => {
    document.getElementById('ed-roster-title')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };

  if (failed && !gate) {
    return (
      <div className="cc-banner cc-banner--warn mb-6" role="status">
        Could not check whether ED alerts page anyone. Open &apos;ED alerts: who gets paged&apos; to check each organization.
      </div>
    );
  }
  if (!gate || gate.ok || !gate.banner) return null;

  return (
    <section
      className="mb-6 rounded-2xl px-5 py-4"
      style={{ background: '#FBE7E0', border: '1px solid #D2553F', color: '#D2553F', fontFamily: 'var(--cc-display)' }}
      role="alert"
      aria-live="assertive"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <div className="flex min-w-0 flex-1 items-start gap-3" style={{ flexBasis: 420 }}>
          <span
            aria-hidden
            className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full"
            style={{ background: '#D2553F', color: '#fff' }}
          >
            <Siren size={18} />
          </span>
          <div className="min-w-0">
            <p className="text-[16px] font-bold leading-snug">{gate.banner}</p>
            <p className="mt-1 text-[13px] font-medium" style={{ color: '#8c3829' }}>
              {gate.missing.length === 1
                ? 'Every ED emergency for this organization waits on the dashboard until someone is added.'
                : `Every ED emergency for these ${gate.missing.length} organizations waits on the dashboard until someone is added.`}
            </p>
          </div>
        </div>
        <button type="button" onClick={goToRoster} className="cc-btn cc-btn--danger" style={{ whiteSpace: 'nowrap' }}>
          Add someone now
        </button>
      </div>
    </section>
  );
}
