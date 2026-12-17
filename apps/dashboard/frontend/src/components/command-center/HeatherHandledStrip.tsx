import { useEffect, useMemo, useState } from 'react';
import { Sparkles } from 'lucide-react';
import {
  fetchResolutionLedger,
  fetchResolutionLedgerStatus,
  type LedgerClosedBy,
  type ResolutionLedgerResponse,
} from '../../api/resolution-ledger';
import { CardHeader } from './primitives';
import '../../lib/command-center/tokens.css';

const CLOSED_BY_LABEL: Record<LedgerClosedBy, string> = {
  heather_autonomous: 'Heather closed it',
  patient: 'Closed with the patient',
  care_team: 'Care team follow-up',
  clinician: 'Clinician confirmed',
  unresolved: 'Still open',
};

export default function HeatherHandledStrip({ patientId }: { patientId: string }) {
  const [ledger, setLedger] = useState<ResolutionLedgerResponse | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchResolutionLedgerStatus()
      .then((status) => {
        if (!status.enabled) return null;
        return fetchResolutionLedger({ patientId, days: 30 });
      })
      .then((response) => {
        if (!cancelled && response) setLedger(response);
      })
      .catch(() => {
        if (!cancelled) setLedger(null);
      });
    return () => {
      cancelled = true;
    };
  }, [patientId]);

  const recent = useMemo(
    () => [...(ledger?.rows ?? [])]
      .sort((a, b) => (b.closedAt ?? b.identifiedAt).localeCompare(a.closedAt ?? a.identifiedAt))
      .slice(0, 3),
    [ledger]
  );

  if (!ledger) return null;

  const handedOff = ledger.totals.handedToCareTeam + ledger.totals.escalated.total;
  return (
    <div className="cc-card p-5">
      <CardHeader
        icon={<Sparkles size={16} style={{ color: 'var(--cc-lavender-deep)' }} aria-hidden />}
        title="What Heather handled"
        count="Last 30 days"
      />
      <div className="mt-4 grid grid-cols-2 gap-3">
        <div className="rounded-xl px-3 py-2.5" style={{ background: 'var(--cc-green-bg)' }}>
          <div className="cc-display text-2xl" style={{ color: 'var(--cc-green)' }}>{ledger.totals.resolvedAlone}</div>
          <div className="text-xs font-semibold" style={{ color: 'var(--cc-ink-soft)' }}>Resolved alone</div>
        </div>
        <div className="rounded-xl px-3 py-2.5" style={{ background: 'var(--cc-amber-bg)' }}>
          <div className="cc-display text-2xl" style={{ color: 'var(--cc-amber)' }}>{handedOff}</div>
          <div className="text-xs font-semibold" style={{ color: 'var(--cc-ink-soft)' }}>Handed off</div>
        </div>
      </div>
      {recent.length > 0 && (
        <ul className="mt-3">
          {recent.map((row) => (
            <li key={row.key} className="flex items-start justify-between gap-3 border-t py-2.5 first:border-0" style={{ borderColor: 'var(--cc-line)' }}>
              <span className="min-w-0 text-sm font-semibold" style={{ color: 'var(--cc-ink)' }}>{row.title}</span>
              <span className="shrink-0 text-xs" style={{ color: 'var(--cc-ink-soft)' }}>{CLOSED_BY_LABEL[row.closedBy]}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
