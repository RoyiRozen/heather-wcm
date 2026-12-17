import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Handshake,
  ShieldAlert,
  Sparkles,
  UserRoundCheck,
} from 'lucide-react';
import {
  fetchResolutionLedger,
  fetchResolutionLedgerStatus,
  type LedgerBucket,
  type LedgerClosedBy,
  type LedgerKind,
  type ResolutionLedgerResponse,
  type ResolutionLedgerRow,
} from '../../api/resolution-ledger';
import { BrandWaves, KpiCard, KpiSkeleton, PageHeader, PageShell } from './primitives';
import CareLoopKpis from './CareLoopKpis';
import '../../lib/command-center/tokens.css';

const BUCKETS: Array<{ value: LedgerBucket | 'all'; label: string }> = [
  { value: 'all', label: 'All outcomes' },
  { value: 'resolved_alone', label: 'Resolved alone' },
  { value: 'resolved_with_patient', label: 'With the patient' },
  { value: 'handed_off', label: 'Handed off' },
  { value: 'escalated', label: 'Escalated' },
  { value: 'open', label: 'Open' },
];

const KINDS: Array<{ value: LedgerKind | 'all'; label: string }> = [
  { value: 'all', label: 'All kinds' },
  { value: 'escalation', label: 'Escalations' },
  { value: 'pending_item', label: 'Pending items' },
  { value: 'followup_requirement', label: 'Follow-up requirements' },
  { value: 'coverage', label: 'Coverage' },
  { value: 'teach_back', label: 'Teach-back' },
  { value: 'care_loop', label: 'Discharge plan loops' },
];

const CLOSED_BY_LABEL: Record<LedgerClosedBy, string> = {
  heather_autonomous: 'Heather closed it',
  patient: 'Closed with the patient',
  care_team: 'Care team follow-up',
  clinician: 'Clinician confirmed',
  unresolved: 'Still open',
};

function shortDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const days = Math.round((Date.now() - date.getTime()) / 86_400_000);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

const VERIFIED_LABEL: Record<string, string> = {
  ehr: 'EHR',
  payer: 'Payer',
  third_party_call: 'Call',
  care_team: 'Care team',
  teach_back: 'Teach-back',
  patient_report: 'Patient said',
};

function hoursBetween(fromIso: string, toIso: string): string {
  const hours = (new Date(toIso).getTime() - new Date(fromIso).getTime()) / 3_600_000;
  if (!Number.isFinite(hours) || hours < 0) return 'Not recorded';
  return hours < 48 ? `${Math.round(hours)} h` : `${Math.round(hours / 24)} days`;
}

function LedgerList({ rows, empty }: { rows: ResolutionLedgerRow[]; empty: string }) {
  if (rows.length === 0) {
    return (
      <p className="rounded-2xl px-5 py-8 text-center text-sm" style={{ color: 'var(--cc-ink-faint)', background: 'var(--cc-paper-2)' }}>
        {empty}
      </p>
    );
  }

  return (
    <ul className="flex flex-col gap-3">
      {rows.map((row) => (
        <li key={row.key} className="cc-card p-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <p className="break-words text-[15px] font-semibold leading-snug" style={{ color: 'var(--cc-ink)' }}>
                {row.title}
              </p>
              <p className="mt-1 text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
                {row.patient.initials} · {row.patient.shortId} · {shortDate(row.closedAt ?? row.identifiedAt)}
                {row.kind === 'care_loop' && row.closedAt && ` · closed in ${hoursBetween(row.identifiedAt, row.closedAt)}`}
              </p>
              {row.kind === 'care_loop' && row.verification && (
                <p className="mt-1 flex flex-wrap gap-1.5">
                  <span className="inline-flex rounded-full px-2 py-0.5 text-[11px] font-semibold" style={{ color: '#4E7BA6', background: 'var(--cc-sky-bg)' }}>
                    {VERIFIED_LABEL[row.verification.split(':')[0]] ?? row.verification.split(':')[0]}
                  </span>
                  {row.verification.includes(':one_tap_approved') && (
                    <span className="inline-flex rounded-full px-2 py-0.5 text-[11px] font-semibold" style={{ color: 'var(--cc-lavender-deep)', background: 'var(--cc-lavender-bg)' }}>
                      One-tap approved
                    </span>
                  )}
                </p>
              )}
            </div>
            <span
              className="inline-flex shrink-0 rounded-full px-2.5 py-1 text-xs font-semibold"
              style={{
                color: row.closedBy === 'unresolved' ? '#B57A43' : '#4E7BA6',
                background: row.closedBy === 'unresolved' ? '#F8EADB' : 'var(--cc-sky-bg)',
              }}
            >
              {CLOSED_BY_LABEL[row.closedBy]}
            </span>
          </div>
        </li>
      ))}
    </ul>
  );
}

export default function ResolutionLedger() {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [ledger, setLedger] = useState<ResolutionLedgerResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [days, setDays] = useState<7 | 30>(7);
  const [bucket, setBucket] = useState<LedgerBucket | 'all'>('all');
  const [kind, setKind] = useState<LedgerKind | 'all'>('all');
  const [presetDraft, setPresetDraft] = useState('');
  const [presetKey, setPresetKey] = useState('');

  useEffect(() => {
    let cancelled = false;
    fetchResolutionLedgerStatus()
      .then((status) => {
        if (!cancelled) setEnabled(Boolean(status.enabled));
      })
      .catch(() => {
        if (!cancelled) setEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const load = useCallback(async () => {
    if (!enabled) return;
    setLoading(true);
    try {
      const response = await fetchResolutionLedger({
        days,
        bucket: bucket === 'all' ? undefined : bucket,
        kind: kind === 'all' ? undefined : kind,
        presetKey: presetKey || undefined,
      });
      setLedger(response);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load the resolution ledger');
    } finally {
      setLoading(false);
    }
  }, [bucket, days, enabled, kind, presetKey]);

  useEffect(() => {
    void load();
  }, [load]);

  const columns = useMemo(() => {
    const sorted = [...(ledger?.rows ?? [])].sort((a, b) =>
      (b.closedAt ?? b.identifiedAt).localeCompare(a.closedAt ?? a.identifiedAt)
    );
    return {
      handled: sorted.filter((row) => row.bucket === 'resolved_alone'),
      human: sorted.filter((row) =>
        row.bucket === 'handed_off' || row.bucket === 'escalated' || row.bucket === 'open'
      ),
    };
  }, [ledger]);

  if (enabled !== true) return null;

  const totals = ledger?.totals;
  return (
    <div className="cc-root cc-root--fill">
      <BrandWaves />
      <PageShell>
        <PageHeader
          eyebrow="Resolution ledger · Closed loop"
          title="What Heather handled"
          sub="A clear record of what Heather found, what she closed herself, and what needed a person to step in."
        />

        {error && (
          <div className="cc-banner cc-banner--error mb-6" role="alert">
            <AlertTriangle size={18} className="mt-0.5 shrink-0" aria-hidden />
            <span>{error}</span>
          </div>
        )}

        {loading && !ledger ? (
          <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
            {Array.from({ length: 4 }).map((_, index) => <KpiSkeleton key={index} />)}
          </div>
        ) : totals ? (
          <>
            <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
              <KpiCard eyebrow="Resolved alone" value={totals.resolvedAlone} label="Closed without a care-team touch" accent="#4E8C73" icon={<Sparkles size={17} aria-hidden />} />
              <KpiCard eyebrow="With the patient" value={totals.resolvedWithPatient} label="Closed together on a call or message" accent="#4E7BA6" icon={<UserRoundCheck size={17} aria-hidden />} delay={0.05} />
              <KpiCard eyebrow="Handed to you" value={totals.handedToCareTeam} label="Needed care-team follow-through" accent="#B57A43" icon={<Handshake size={17} aria-hidden />} delay={0.1} />
              <KpiCard eyebrow="Escalated" value={totals.escalated.total} label={`${totals.escalated.verified} verified · ${totals.escalated.open} open`} accent="#D2553F" icon={<ShieldAlert size={17} aria-hidden />} delay={0.15} />
            </div>

            <div className="mt-4 flex items-center gap-2 rounded-2xl px-4 py-3 text-sm" style={{ background: 'var(--cc-green-bg)', color: 'var(--cc-green)' }}>
              <CheckCircle2 size={17} className="shrink-0" aria-hidden />
              <span className="font-semibold">
                {totals.resolvedAloneRatePct === null
                  ? 'Not enough data yet'
                  : `${totals.resolvedAloneRatePct}% of what Heather found she closed herself`}
              </span>
            </div>

            <div className="mt-6 flex flex-wrap items-end gap-3 rounded-2xl border bg-white/80 p-4" style={{ borderColor: 'var(--cc-line)' }}>
              <div>
                <span className="cc-eyebrow block pb-1.5">Period</span>
                <div className="flex gap-1 rounded-xl p-1" style={{ background: 'var(--cc-paper-2)' }}>
                  {([7, 30] as const).map((value) => (
                    <button key={value} type="button" onClick={() => setDays(value)} className="rounded-lg px-3 py-1.5 text-sm font-semibold" style={{ color: days === value ? '#fff' : 'var(--cc-ink-soft)', background: days === value ? 'var(--cc-ink)' : 'transparent' }}>
                      {value} days
                    </button>
                  ))}
                </div>
              </div>
              <label className="min-w-[180px] flex-1">
                <span className="cc-eyebrow block pb-1.5">Outcome</span>
                <select value={bucket} onChange={(event) => setBucket(event.target.value as LedgerBucket | 'all')} className="w-full rounded-xl border bg-white px-3 py-2 text-sm" style={{ borderColor: 'var(--cc-line-strong)', color: 'var(--cc-ink)' }}>
                  {BUCKETS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                </select>
              </label>
              <label className="min-w-[180px] flex-1">
                <span className="cc-eyebrow block pb-1.5">Kind</span>
                <select value={kind} onChange={(event) => setKind(event.target.value as LedgerKind | 'all')} className="w-full rounded-xl border bg-white px-3 py-2 text-sm" style={{ borderColor: 'var(--cc-line-strong)', color: 'var(--cc-ink)' }}>
                  {KINDS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                </select>
              </label>
              <form className="flex min-w-[240px] flex-[1.3] items-end gap-2" onSubmit={(event) => { event.preventDefault(); setPresetKey(presetDraft.trim()); }}>
                <label className="min-w-0 flex-1">
                  <span className="cc-eyebrow block pb-1.5">Preset</span>
                  <input value={presetDraft} onChange={(event) => setPresetDraft(event.target.value)} placeholder="All presets" className="w-full rounded-xl border bg-white px-3 py-2 text-sm" style={{ borderColor: 'var(--cc-line-strong)', color: 'var(--cc-ink)' }} />
                </label>
                <button type="submit" className="cc-btn" style={{ minHeight: 38 }}>Apply</button>
              </form>
            </div>

            <CareLoopKpis from={ledger.period.from} to={ledger.period.to} />

            {ledger.rows.length === 0 ? (
              <div className="cc-card mt-6 p-8 text-center">
                <p className="font-semibold" style={{ color: 'var(--cc-ink)' }}>Nothing matches these filters yet</p>
                <p className="mt-1 text-sm" style={{ color: 'var(--cc-ink-soft)' }}>Try a longer period or a broader outcome.</p>
              </div>
            ) : (
              <div className="mt-8 grid grid-cols-1 gap-7 lg:grid-cols-2">
                <section aria-label="Heather handled">
                  <h2 className="cc-display text-xl">Heather handled <span style={{ color: 'var(--cc-ink-faint)', fontWeight: 500 }}>· {columns.handled.length}</span></h2>
                  <p className="mb-3 mt-1 text-sm" style={{ color: 'var(--cc-ink-soft)' }}>Verified loops she closed without a care-team touch.</p>
                  <LedgerList rows={columns.handled} empty="No independently closed loops match these filters." />
                </section>
                <section aria-label="Needed a human">
                  <h2 className="cc-display text-xl">Needed a human <span style={{ color: 'var(--cc-ink-faint)', fontWeight: 500 }}>· {columns.human.length}</span></h2>
                  <p className="mb-3 mt-1 text-sm" style={{ color: 'var(--cc-ink-soft)' }}>Hand-offs, escalations, and loops that are still open.</p>
                  <LedgerList rows={columns.human} empty="Nothing currently needs a person in these filters." />
                </section>
              </div>
            )}
          </>
        ) : null}
      </PageShell>
    </div>
  );
}
