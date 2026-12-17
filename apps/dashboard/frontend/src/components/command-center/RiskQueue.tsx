/**
 * High-Risk Patient Queue - ranked carousel of patients by composite risk score.
 */
import { useState, type ReactNode } from 'react';
import { Search, SearchX, Users } from 'lucide-react';
import type { Escalation, Patient } from '../../api';
import { assessRisk, patientName, type RiskAssessment } from '../../lib/command-center/riskScoring';
import { tierColor } from './primitives';
import { openEscalationsZone, ZONE_META } from '../../lib/command-center/zones';

export interface QueueRow {
  patient: Patient;
  escalations: Escalation[];
  risk: RiskAssessment;
}

const FRESH_ESCALATION_WINDOW_MS = 6 * 60 * 60 * 1000; // 6 hours

// eslint-disable-next-line react-refresh/only-export-components
export function buildQueue(patients: Patient[], escalations: Escalation[]): QueueRow[] {
  const byPatient = new Map<string, Escalation[]>();
  for (const e of escalations) {
    const list = byPatient.get(e.patientId) || [];
    list.push(e);
    byPatient.set(e.patientId, list);
  }
  const now = Date.now();
  const isFresh = (row: QueueRow): boolean =>
    row.risk.newestOpenEscalationAt !== null &&
    now - row.risk.newestOpenEscalationAt <= FRESH_ESCALATION_WINDOW_MS;

  return patients
    .map((patient) => {
      const escs = byPatient.get(patient.id) || [];
      return { patient, escalations: escs, risk: assessRisk(patient, escs) };
    })
    .sort((a, b) => {
      const aFresh = isFresh(a);
      const bFresh = isFresh(b);
      if (aFresh !== bFresh) return aFresh ? -1 : 1;
      if (aFresh && bFresh) {
        return (b.risk.newestOpenEscalationAt ?? 0) - (a.risk.newestOpenEscalationAt ?? 0);
      }
      return b.risk.score - a.risk.score;
    });
}

interface RiskQueueProps {
  rows: QueueRow[];
  selectedId?: string;
  onSelect: (row: QueueRow) => void;
  onOpenAlert: (escalation: Escalation) => void;
  query?: string;
  onQueryChange?: (q: string) => void;
}

/** Floating centred title tab shared by the home-screen cards ("Active Patient",
 *  "Patient Queue") so both read as one system. The parent card must be
 *  `relative overflow-visible` with enough top padding to clear the tab. */
export function FloatingCardTitle({ children }: { children: ReactNode }) {
  return (
    <h2
      className="cc-display absolute left-1/2 top-0 -translate-x-1/2 -translate-y-1/2 whitespace-nowrap rounded-full border px-5 py-1.5 text-center text-sm font-semibold"
      style={{
        margin: 0,
        background: 'var(--cc-card)',
        borderColor: 'var(--cc-line)',
        color: 'var(--cc-slate)',
        boxShadow: 'var(--cc-shadow-sm)',
        letterSpacing: 0,
        zIndex: 30,
      }}
    >
      {children}
    </h2>
  );
}

const FILTERS = [
  { key: 'high', label: 'Risk', activeBg: 'var(--cc-red)' },
  { key: 'stable', label: 'Stable', activeBg: 'var(--cc-green)' },
] as const;

export default function RiskQueue({
  rows,
  selectedId,
  onSelect,
  query,
  onQueryChange,
}: RiskQueueProps) {
  const [filter, setFilter] = useState<'high' | 'stable'>('high');
  const visibleRows = rows.filter((row) =>
    filter === 'high' ? row.risk.tier === 'red' : row.risk.tier === 'green',
  );

  // Cap the scroll region to exactly two rows. Cards are a fixed height (below),
  // so two rows is a hard constant — no runtime measurement to get wrong.
  const CARD_H = 66; // must match the card's h-[66px]
  const GRID_GAP = 8; // gap-2
  const SCROLL_PAD = 8; // p-1 top + bottom
  const twoRowMax = CARD_H * 2 + GRID_GAP + SCROLL_PAD;

  return (
    <div className="cc-card relative max-w-full overflow-visible px-6 pb-6 pt-10">
      <FloatingCardTitle>Patient Queue</FloatingCardTitle>

      {/* Toolbar — search (tied to the dashboard query state) + Risk/Stable toggle */}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <label
          className="flex h-10 min-w-0 flex-1 items-center gap-2 rounded-full border bg-white px-4 transition focus-within:border-[var(--cc-sky-deep)] focus-within:shadow-[0_0_0_3px_rgba(167,207,242,0.45)]"
          style={{ borderColor: 'var(--cc-line-strong)', maxWidth: 360, minWidth: 200 }}
        >
          <Search size={16} aria-hidden style={{ color: 'var(--cc-ink-soft)', flexShrink: 0 }} />
          <input
            value={query ?? ''}
            onChange={(e) => onQueryChange?.(e.target.value)}
            placeholder="Search patients…"
            aria-label="Search patients"
            className="w-full min-w-0 border-0 bg-transparent text-sm shadow-none outline-none focus:shadow-none"
            style={{ color: 'var(--cc-ink)' }}
          />
        </label>

        <div
          role="tablist"
          aria-label="Risk filter"
          className="inline-flex h-10 shrink-0 items-center gap-1 rounded-full border p-1"
          style={{ borderColor: 'var(--cc-line-strong)', background: 'var(--cc-card)' }}
        >
          {FILTERS.map((f) => {
            const active = filter === f.key;
            return (
              <button
                key={f.key}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setFilter(f.key)}
                className="h-8 rounded-full px-4 text-[13px] font-semibold transition-colors"
                style={{
                  border: 'none',
                  background: active ? f.activeBg : 'transparent',
                  color: active ? '#fff' : 'var(--cc-ink-soft)',
                }}
              >
                {f.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Tiles fill the panel width; the region scrolls once the panel gets long.
          The small inset keeps the selection outline from being clipped. */}
      <div className="cc-scroll -mx-1 max-w-full p-1" style={{ maxHeight: twoRowMax, overflowY: 'auto', overflowX: 'hidden', scrollbarGutter: 'stable' }}>
        {visibleRows.length ? (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(120px,1fr))] items-start gap-2">
            {visibleRows.map((row) => {
              const { patient, risk } = row;
              const firstName = (patient.firstName || '').trim();
              const displayName = firstName
                ? (patient.lastName ? `${firstName} ${patient.lastName.trim().charAt(0).toUpperCase()}.` : firstName)
                : patientName(patient);
              // Colour = the patient's assigned zone (RED / YELLOW from open
              // escalations), falling back to the composite risk tier. Both the
              // top-left pill and the bottom wash read from this same shade.
              const zone = openEscalationsZone(row.escalations);
              const color = tierColor(zone ? ZONE_META[zone].tier : risk.tier);
              const isSelected = patient.id === selectedId;
              const baseBg = isSelected ? 'var(--cc-sky-bg)' : 'var(--cc-card)';
              // The status wash sits solid along the bottom edge for a few px,
              // then fades up into the card background.
              const cardBg = `linear-gradient(to top, ${color.bg} 0, ${color.bg} 15px, transparent 55%), ${baseBg}`;

              return (
                <article
                  key={patient.id}
                  role="button"
                  tabIndex={0}
                  aria-pressed={isSelected}
                  onClick={() => onSelect(row)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onSelect(row);
                    }
                  }}
                  className="relative flex h-[66px] min-h-0 min-w-0 cursor-pointer flex-col overflow-hidden rounded-lg border px-2.5 pb-2 pt-5 transition hover:-translate-y-0.5 hover:shadow-[var(--cc-shadow-md)]"
                  style={{
                    // Landscape cards; status reads as the bottom-left diagonal wedge.
                    // Selection = one neutral Sky outline.
                    borderColor: isSelected ? 'var(--cc-sky)' : 'var(--cc-line)',
                    boxShadow: isSelected ? '0 0 0 1px var(--cc-sky), var(--cc-shadow-sm)' : 'var(--cc-shadow-sm)',
                    background: cardBg,
                  }}
                >
                  {/* Priority pill flush in the top-left corner — the card's
                      overflow-hidden clips it to the rounded corner. Rank sits
                      top-right in the padded flow. */}
                  <span
                    className="cc-mono absolute left-0 top-0 inline-flex items-center gap-0.5 rounded-br-lg px-1.5 py-0.5 text-[10px] font-bold"
                    aria-hidden
                    style={{ background: color.bg, color: color.fg }}
                  >
                    <span style={{ width: 4, height: 4, borderRadius: 99, background: color.fg, display: 'inline-block' }} />
                    <span>{typeof risk.score === 'number' ? risk.score : ''}</span>
                  </span>
                  {/* Name, centred; the card's top padding clears the corner pill. */}
                  <div
                    className="cc-display flex min-w-0 flex-1 items-center justify-center text-center text-base font-semibold"
                    style={{ color: 'var(--cc-ink)', lineHeight: 1.2, overflowWrap: 'anywhere' }}
                  >
                    {displayName}
                  </div>
                </article>
              );
            })}
          </div>
        ) : (
          <div className="cc-empty">
            {query?.trim() ? <SearchX size={24} aria-hidden /> : <Users size={24} aria-hidden />}
            <span>
              {query?.trim()
                ? `No ${filter === 'high' ? 'high-risk' : 'stable'} patients match your search.`
                : rows.length
                  ? `No ${filter === 'high' ? 'high-risk' : 'stable'} patients in this view.`
                  : 'No patients in panel yet.'}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
