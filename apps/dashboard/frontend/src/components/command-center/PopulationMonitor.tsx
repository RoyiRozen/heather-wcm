/**
 * Population Monitor — the whole enrolled pilot at a glance.
 *
 * Layout:
 *   ┌─────────────────────────────────────────────────┐
 *   │ Total Patients Enrolled: XXX                     │
 *   │ At Risk — horizontally-scrollable patient cards  │
 *   │ ┌───────────────────────────────────────────┐   │
 *   │ │ [sort]        [search]          [legend]   │   │
 *   │ │ A  [ t : h : w : s ]                        │   │
 *   │ │ B  [ t : h : w : s ]   → expand to patients │   │
 *   │ └───────────────────────────────────────────┘   │
 *   └─────────────────────────────────────────────────┘
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Search, ShieldCheck, Users, X } from 'lucide-react';
import { api, type Escalation, type Patient } from '../../api';
import { dashboardWS } from '../../lib/dashboard-websocket';
import { ESCALATIONS_CHANGED_EVENT } from '../../lib/escalationRefresh';
import '../../lib/command-center/tokens.css';
import { initials, patientName } from '../../lib/command-center/riskScoring';
import { deriveDemographics } from '../../lib/command-center/patientData';
import { Avatar, PageHeader, PageShell, RiskPill, Spinner, tierColor } from './primitives';
import { buildQueue, type QueueRow } from './RiskQueue';

function navigate(path: string) {
  window.history.pushState({}, '', path);
}

/**
 * Match a patient against a free-text search: name, phone number (with or
 * without formatting), patient ID, or MRN. `q` must be lowercased + trimmed.
 */
function patientMatchesQuery(patient: Patient, q: string): boolean {
  if (!q) return true;
  const demo = deriveDemographics(patient);
  const haystack = [
    patientName(patient),
    patient.firstName,
    patient.lastName,
    patient.phone,
    demo.mrn,
    patient.id,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  if (haystack.includes(q)) return true;

  const digits = q.replace(/\D/g, '');
  if (digits.length >= 3) {
    const phoneDigits = (patient.phone ?? '').replace(/\D/g, '');
    if (phoneDigits.includes(digits)) return true;
  }
  return false;
}

const SORT_KEY = 'cc.populationSort';
type SortMode = 'last' | 'first';

/** The comparable/groupable name string for a patient under the active sort. */
function sortKey(p: Patient, mode: SortMode): string {
  const first = (p.firstName || '').trim();
  const last = (p.lastName || '').trim();
  const key = mode === 'last' ? `${last} ${first}` : `${first} ${last}`;
  return (key.trim() || patientName(p)).toLowerCase();
}

/** The A–Z bucket a patient falls into (non-alphabetic names bucket under '#'). */
function groupLetter(p: Patient, mode: SortMode): string {
  const ch = sortKey(p, mode).charAt(0).toUpperCase();
  return /[A-Z]/.test(ch) ? ch : '#';
}

interface LetterGroupData {
  letter: string;
  rows: QueueRow[];
  total: number;
  high: number;
  watch: number;
  stable: number;
}

export default function PopulationMonitor() {
  const [patients, setPatients] = useState<Patient[]>([]);
  const [escalations, setEscalations] = useState<Escalation[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState('');
  const [sortMode, setSortMode] = useState<SortMode>(() => {
    try {
      return localStorage.getItem(SORT_KEY) === 'first' ? 'first' : 'last';
    } catch {
      return 'last';
    }
  });
  const [selectedLetter, setSelectedLetter] = useState<string | null>(null);
  const didInitLetter = useRef(false);

  const selectSort = (next: SortMode) => {
    setSortMode(next);
    try {
      localStorage.setItem(SORT_KEY, next);
    } catch {
      // localStorage unavailable (private mode) — selection just won't persist.
    }
  };

  const toggleLetter = (letter: string) =>
    setSelectedLetter((prev) => (prev === letter ? null : letter));

  const fetchData = () =>
    Promise.all([api.getPatients(), api.getEscalations({ status: 'unreviewed' })]);

  useEffect(() => {
    let active = true;
    fetchData()
      .then(([p, e]) => {
        if (!active) return;
        setPatients(p);
        setEscalations(e);
      })
      .catch((err) => console.error('Population monitor load failed', err))
      .finally(() => active && setLoading(false));
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    dashboardWS.connect().catch(() => {
      // polling fallback inside dashboardWS
    });
    const refresh = () => {
      fetchData()
        .then(([p, e]) => {
          setPatients(p);
          setEscalations(e);
        })
        .catch((err) => console.error('Population monitor refresh failed', err));
    };
    const unsubscribeEscalation = dashboardWS.on('escalation:created', refresh);
    const unsubscribeConnected = dashboardWS.on('connected', refresh);
    const onEscalationsChanged = () => refresh();
    window.addEventListener(ESCALATIONS_CHANGED_EVENT, onEscalationsChanged);
    return () => {
      unsubscribeEscalation();
      unsubscribeConnected();
      window.removeEventListener(ESCALATIONS_CHANGED_EVENT, onEscalationsChanged);
    };
  }, []);

  const rows = useMemo(() => buildQueue(patients, escalations), [patients, escalations]);

  // At-risk band = high-risk (red) tier, in the queue's ranked order.
  const atRisk = useMemo(() => rows.filter((r) => r.risk.tier === 'red'), [rows]);

  // Alphabetical groups (respecting the sort mode + search filter).
  const groups = useMemo<LetterGroupData[]>(() => {
    const q = query.trim().toLowerCase();
    const filtered = q ? rows.filter((r) => patientMatchesQuery(r.patient, q)) : rows;
    const map = new Map<string, QueueRow[]>();
    for (const r of filtered) {
      const letter = groupLetter(r.patient, sortMode);
      const list = map.get(letter) || [];
      list.push(r);
      map.set(letter, list);
    }
    return [...map.keys()]
      .sort((a, b) => a.localeCompare(b))
      .map((letter) => {
        const list = map
          .get(letter)!
          .sort((a, b) => sortKey(a.patient, sortMode).localeCompare(sortKey(b.patient, sortMode)));
        return {
          letter,
          rows: list,
          total: list.length,
          high: list.filter((r) => r.risk.tier === 'red').length,
          watch: list.filter((r) => r.risk.tier === 'amber').length,
          stable: list.filter((r) => r.risk.tier === 'green').length,
        };
      });
  }, [rows, query, sortMode]);

  // Default the open letter to "A" (or the first available) once data lands.
  useEffect(() => {
    if (didInitLetter.current || groups.length === 0) return;
    setSelectedLetter(groups.some((g) => g.letter === 'A') ? 'A' : groups[0].letter);
    didInitLetter.current = true;
  }, [groups]);

  const searching = query.trim().length > 0;

  // Which letters' patient lists are shown below the alphabet grid: while
  // searching, every letter with a match; otherwise just the selected one.
  const activeGroups = useMemo(
    () => (searching ? groups : groups.filter((g) => g.letter === selectedLetter)),
    [searching, groups, selectedLetter],
  );

  const openProfile = (row: QueueRow) =>
    navigate(`/clinician-dashboard/patient/${row.patient.id}`);

  return (
    <div className="cc-root cc-root--population">
      <PageShell>
        <PageHeader
          eyebrow="Care Team · Pilot Population"
          title={
            <>
              Total Patients Enrolled:{' '}
              {loading ? (
                <span style={{ color: 'var(--cc-ink-faint)' }}>…</span>
              ) : (
                <span className="cc-mono" style={{ color: 'var(--cc-sky-deep)' }}>{rows.length}</span>
              )}
            </>
          }
        />

        {loading ? (
          <Spinner />
        ) : (
          <div className="flex flex-col gap-6">
            {/* ── At Risk ── */}
            <section className="cc-card p-6">
              <div className="mb-4 flex items-center gap-2">
                <span className="cc-eyebrow" style={{ color: 'var(--cc-red)' }}>At Risk</span>
                <span
                  className="cc-mono rounded-full px-2 py-0.5 text-xs font-semibold"
                  style={{ background: 'var(--cc-red-bg)', color: 'var(--cc-red)' }}
                >
                  {atRisk.length}
                </span>
                <span aria-hidden className="h-px flex-1" style={{ background: 'var(--cc-line)' }} />
              </div>
              {atRisk.length ? (
                <div className="cc-scroll flex gap-3 overflow-x-auto pb-1">
                  {atRisk.map((row) => (
                    <AtRiskCard key={row.patient.id} row={row} onOpen={() => openProfile(row)} />
                  ))}
                </div>
              ) : (
                <div className="flex items-center gap-2 text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
                  <ShieldCheck size={18} style={{ color: 'var(--cc-green)' }} aria-hidden />
                  No at-risk patients right now.
                </div>
              )}
            </section>

            {/* ── All patients, alphabetical ── */}
            <section className="cc-card p-6">
              {/* Header row: sort (left) · search (centered) · legend (right).
                  Equal-width outer columns keep the search bar truly centered
                  and the spacing on both sides balanced. */}
              <div className="mb-6 grid grid-cols-1 items-center gap-4 lg:grid-cols-3">
                <div className="flex items-center gap-2 lg:justify-self-start">
                  <span className="text-sm font-semibold" style={{ color: 'var(--cc-ink-soft)' }}>Sort by:</span>
                  <SortToggle mode={sortMode} onChange={selectSort} />
                </div>
                <div className="flex w-full justify-center lg:justify-self-center">
                  <div
                    className="flex items-center gap-2 px-4 transition-shadow focus-within:shadow-[0_0_0_3px_rgba(167,207,242,0.45)]"
                    style={{
                      borderRadius: 99,
                      height: 44,
                      background: 'var(--cc-card)',
                      border: '1px solid var(--cc-line-strong)',
                      width: '100%',
                      maxWidth: 440,
                    }}
                  >
                    <Search size={17} className="shrink-0" style={{ color: 'var(--cc-ink-soft)' }} aria-hidden />
                    <input
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      placeholder="Search by name, phone, patient ID, or MRN…"
                      aria-label="Search patients"
                      className="w-full min-w-0 border-0 bg-transparent text-sm outline-none focus:shadow-none focus:ring-0"
                      style={{ color: 'var(--cc-ink)', boxShadow: 'none' }}
                    />
                    {query && (
                      <button
                        type="button"
                        onClick={() => setQuery('')}
                        aria-label="Clear search"
                        className="shrink-0 rounded-full p-1.5 transition-colors hover:bg-black/[.05]"
                      >
                        <X size={16} style={{ color: 'var(--cc-ink-soft)' }} />
                      </button>
                    )}
                  </div>
                </div>
                <div className="lg:justify-self-end">
                  <Legend />
                </div>
              </div>

              {/* Alphabet — horizontal, wrapping. Each tile: letter with its
                  [ enrolled : high : watch : stable ] counts attached below. */}
              {groups.length === 0 ? (
                <div className="cc-empty">
                  {searching ? (
                    <Search size={28} style={{ color: 'var(--cc-ink-faint)' }} aria-hidden />
                  ) : (
                    <Users size={28} style={{ color: 'var(--cc-ink-faint)' }} aria-hidden />
                  )}
                  <strong>{searching ? 'No matches' : 'No patients enrolled yet'}</strong>
                  <span>
                    {searching ? `No patients match “${query.trim()}”.` : 'No patients enrolled yet.'}
                  </span>
                </div>
              ) : (
                <>
                  <div className="flex flex-wrap justify-center gap-2">
                    {groups.map((g) => {
                      const selected = !searching && selectedLetter === g.letter;
                      return (
                        <button
                          key={g.letter}
                          type="button"
                          onClick={() => toggleLetter(g.letter)}
                          aria-pressed={selected}
                          className="flex flex-col items-center rounded-xl border px-4 py-3 transition-all hover:-translate-y-0.5 hover:shadow-[var(--cc-shadow-sm)]"
                          style={{
                            minWidth: 104,
                            borderColor: selected ? 'var(--cc-sky)' : 'var(--cc-line)',
                            background: selected ? 'rgba(167,207,242,0.16)' : 'var(--cc-card)',
                            boxShadow: selected ? '0 0 0 1px var(--cc-sky)' : 'none',
                          }}
                        >
                          <span
                            className="cc-display"
                            style={{ fontSize: 24, fontWeight: 700, color: 'var(--cc-ink)', lineHeight: 1 }}
                          >
                            {g.letter}
                          </span>
                          <span
                            className="cc-mono mt-2 flex items-center gap-1 text-[14px]"
                            style={{ fontWeight: 700 }}
                          >
                            <Count value={g.total} color="var(--cc-sky-deep)" title="Enrolled" />
                            <Sep />
                            <Count value={g.high} color="var(--cc-red)" title="High risk" />
                            <Sep />
                            <Count value={g.watch} color="var(--cc-amber)" title="Watch" />
                            <Sep />
                            <Count value={g.stable} color="var(--cc-green)" title="Stable" />
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  {/* Patients for the selected letter (or every match while searching) */}
                  {activeGroups.length > 0 && (
                    <div className="mt-6 flex flex-col gap-6 border-t pt-6" style={{ borderColor: 'var(--cc-line)' }}>
                      {activeGroups.map((g) => (
                        <div key={g.letter}>
                          <div className="mb-3 flex items-center gap-2">
                            <span className="cc-display" style={{ fontSize: 18, fontWeight: 700, color: 'var(--cc-ink)' }}>
                              {g.letter}
                            </span>
                            <span className="cc-mono text-xs font-semibold" style={{ color: 'var(--cc-ink-soft)' }}>{g.total}</span>
                            <span aria-hidden className="h-px flex-1" style={{ background: 'var(--cc-line)' }} />
                          </div>
                          <div className="grid grid-cols-1 gap-2 md:grid-cols-2 lg:grid-cols-3">
                            {g.rows.map((row) => (
                              <PatientRow key={row.patient.id} row={row} onOpen={() => openProfile(row)} />
                            ))}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}
            </section>
          </div>
        )}
      </PageShell>
    </div>
  );
}

/* ─────────────────────────── sub-components ─────────────────────────── */

function SortToggle({ mode, onChange }: { mode: SortMode; onChange: (m: SortMode) => void }) {
  return (
    <div
      className="inline-flex items-center gap-1 rounded-full p-1"
      style={{ background: 'var(--cc-paper-2)', border: '1px solid var(--cc-line)' }}
      role="tablist"
      aria-label="Sort patients by"
    >
      <SortTab label="Last name" active={mode === 'last'} onClick={() => onChange('last')} />
      <SortTab label="First name" active={mode === 'first'} onClick={() => onChange('first')} />
    </div>
  );
}

function SortTab({ label, active, onClick }: { label: string; active: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className="rounded-full px-4 py-2 text-[13px] font-semibold transition-all"
      style={{
        background: active ? '#fff' : 'transparent',
        color: active ? 'var(--cc-sky-deep)' : 'var(--cc-ink-soft)',
        boxShadow: active ? 'var(--cc-shadow-sm)' : 'none',
      }}
    >
      {label}
    </button>
  );
}

function Legend() {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[14px] font-medium" style={{ color: 'var(--cc-ink-soft)' }}>
      <LegendItem color="var(--cc-sky-deep)" label="Enrolled" />
      <LegendItem color="var(--cc-red)" label="High risk" />
      <LegendItem color="var(--cc-amber)" label="Watch" />
      <LegendItem color="var(--cc-green)" label="Stable" />
    </div>
  );
}

function LegendItem({ color, label }: { color: string; label: string }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span aria-hidden style={{ width: 10, height: 10, borderRadius: 99, background: color, display: 'inline-block' }} />
      {label}
    </span>
  );
}

function Sep() {
  return <span style={{ color: 'var(--cc-ink-faint)' }}>:</span>;
}

function Count({ value, color, title }: { value: number; color: string; title: string }) {
  return (
    <span title={title} style={{ color, minWidth: 14, textAlign: 'center' }}>
      {value}
    </span>
  );
}

/** A single patient card in the horizontally-scrollable At Risk band. */
function AtRiskCard({ row, onOpen }: { row: QueueRow; onOpen: () => void }) {
  const { patient, risk } = row;
  const c = tierColor(risk.tier);
  // The concern that prompted the risk — prefer the newest open escalation's
  // reason (e.g. "Missed dose"), falling back to the top risk driver.
  const concern =
    [...(row.escalations || [])]
      .filter((e) => e.status !== 'resolved')
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())[0]?.reason ||
    risk.drivers[0] ||
    'Active concern';
  return (
    <button
      type="button"
      onClick={onOpen}
      className="cc-card flex shrink-0 flex-col gap-3 p-4 text-left transition-all hover:-translate-y-0.5 hover:shadow-[var(--cc-shadow-md)]"
      style={{ width: 280, borderRadius: 'var(--cc-radius-sm)', background: `linear-gradient(135deg, ${c.bg}, #fff 62%)` }}
    >
      <div className="flex items-center gap-2.5">
        <Avatar text={initials(patient)} tier={risk.tier} size={36} />
        <div className="cc-display min-w-0 truncate text-[15px] font-semibold" style={{ color: 'var(--cc-ink)' }}>
          {patientName(patient)}
        </div>
      </div>
      <div className="line-clamp-2 text-sm leading-snug" style={{ color: 'var(--cc-ink-soft)' }}>
        {concern}
      </div>
    </button>
  );
}

/** A patient row shown under an expanded alphabet letter. Status is conveyed by
 *  the tinted avatar + risk pill (no colored left stroke — brand rule). */
function PatientRow({ row, onOpen }: { row: QueueRow; onOpen: () => void }) {
  const { patient, risk } = row;
  return (
    <button
      type="button"
      onClick={onOpen}
      className="flex min-h-[52px] items-center gap-3 rounded-xl bg-white px-3.5 py-2.5 text-left transition-all hover:-translate-y-px hover:bg-[var(--cc-sky-bg)] hover:shadow-[var(--cc-shadow-sm)]"
      style={{ border: '1px solid var(--cc-line)' }}
    >
      <Avatar text={initials(patient)} tier={risk.tier} size={30} />
      <span className="min-w-0 flex-1 truncate text-sm font-medium" style={{ color: 'var(--cc-ink)' }}>
        {patientName(patient)}
      </span>
      <RiskPill tier={risk.tier} small />
    </button>
  );
}
