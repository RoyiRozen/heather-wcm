/**
 * Comprehension — ED pilot patient-profile section.
 *
 * Shows what the patient could and could not say back in their own words, per
 * teach-back item, with their actual quote. This is the study's primary process
 * outcome (share of REQUIRED items answered correctly), and it is also the most
 * clinically useful thing on the page: an item still `incorrect` after a
 * re-teach is a patient going home not knowing when to come back.
 *
 * Renders only for patients on the ED lane with results on file — it stays out
 * of the way entirely for CTP patients.
 */
import { useEffect, useState } from 'react';
import { Check, CircleDashed, GraduationCap, X } from 'lucide-react';
import { type TeachBackCallScore, type TeachBackResultRow } from '../../api';
import { dashboardWS } from '../../lib/dashboard-websocket';
import { applyLiveTeachBackResult } from '../../lib/command-center/liveReasoning';
import {
  getPatientTeachBackWithRollup,
  type ComprehensionRollup,
} from '../../api/teach-back-rollup';
import { CardHeader } from './primitives';

/**
 * Item keys are stable identifiers from the diagnosis modules
 * (apps/api/src/lib/ed-diagnosis-modules.ts). Humanize them rather than
 * shipping a second copy of the label table that could drift out of sync:
 * `abd_return_precautions` → "Abd return precautions".
 */
function humanizeItemKey(key: string): string {
  const spaced = key.replace(/_/g, ' ').trim();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/**
 * Outcome pill. Warm brand accents only — sage / sand / coral, never
 * traffic-light colors (brand rule), and never a colored left stroke on a row.
 */
function OutcomePill({ outcome }: { outcome: TeachBackResultRow['outcome'] }) {
  const style =
    outcome === 'correct'
      ? { color: 'var(--cc-green)', background: 'var(--cc-green-bg)', label: 'Correct', Icon: Check }
      : outcome === 'partial'
        ? { color: 'var(--cc-amber)', background: 'var(--cc-amber-bg)', label: 'Partial', Icon: CircleDashed }
        : { color: '#D2553F', background: '#FBE7E0', label: 'Incorrect', Icon: X };
  const { Icon } = style;

  return (
    <span
      className="cc-mono inline-flex shrink-0 items-center gap-1 rounded-full font-bold"
      style={{
        color: style.color,
        background: style.background,
        fontSize: 12,
        letterSpacing: '0.05em',
        padding: '3px 10px',
        textTransform: 'uppercase',
        whiteSpace: 'nowrap',
      }}
    >
      <Icon size={12} strokeWidth={3} aria-hidden="true" />
      {style.label}
    </span>
  );
}

function formatWhen(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

export function ComprehensionCard({
  patientId,
  /** Wraps the card only when there is something to show, so a CTP profile
   *  doesn't render an empty bordered section. */
  wrapper,
}: {
  patientId: string;
  wrapper?: (children: React.ReactNode) => React.ReactElement;
}) {
  const [results, setResults] = useState<TeachBackResultRow[]>([]);
  const [callScores, setCallScores] = useState<TeachBackCallScore[]>([]);
  const [rollup, setRollup] = useState<ComprehensionRollup | null>(null);
  const [loading, setLoading] = useState(true);
  const [expanded, setExpanded] = useState<string | null>(null);
  /** G2: bumped when a live event names an item this card has not loaded yet. */
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let active = true;
    // A live-event refetch (reloadKey > 0) must NOT blank the card: `loading`
    // hides it entirely, so the clinician would watch it vanish mid-call.
    if (reloadKey === 0) setLoading(true);
    getPatientTeachBackWithRollup(patientId)
      .then((data) => {
        if (!active) return;
        setResults(data.results ?? []);
        setCallScores(data.callScores ?? []);
        setRollup(data.rollup ?? null);
      })
      .catch(() => {
        if (!active) return;
        // A failed LIVE refetch keeps what is on screen — the rows are still
        // true, the server just did not answer this time.
        if (reloadKey > 0) return;
        setResults([]);
        setCallScores([]);
        setRollup(null);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [patientId, reloadKey]);

  /**
   * G2 — live per-item updates during the call.
   *
   * The dashboard socket carries `teach_back:result` the moment the row
   * persists. A known item is updated IN PLACE (no refetch, so the card does
   * not flash and the reader does not lose their place); an item this card has
   * never seen bumps `reloadKey`, which re-runs the loader above — a new item
   * needs its real row, and only the server has it.
   */
  useEffect(() => {
    dashboardWS.connect().catch(() => {
      // Falls back to polling inside the client; worst case the card updates
      // when the page is next loaded, which is today's behavior.
    });
    const unsubscribe = dashboardWS.on(
      'teach_back:result',
      (payload: {
        patientId?: string;
        transcriptId?: string | null;
        itemKey?: string;
        outcome?: string;
        attempts?: number;
        reTaught?: boolean;
      }) => {
        if (!payload || payload.patientId !== patientId) return;
        setResults((current) => {
          const next = applyLiveTeachBackResult(current, payload);
          if (next === null) {
            // Unknown item — ask the server for the real row.
            setReloadKey((key) => key + 1);
            return current;
          }
          return next;
        });
      },
    );
    return unsubscribe;
  }, [patientId]);

  // Nothing logged yet (or not an ED patient): render nothing rather than an
  // empty card on every CTP profile.
  if (loading || results.length === 0) return null;

  // Newest call first — callScores mirrors the order results arrive in.
  const latestScore = callScores.find((s) => s.ratio !== null);
  const rollupByItem = new Map(rollup?.byItem.map((item) => [item.itemKey, item]) ?? []);

  const card = (
    <div id="comprehension">
      <CardHeader
        icon={<GraduationCap size={16} style={{ color: 'var(--cc-sky-deep)' }} />}
        title="Comprehension"
        count={results.length}
        action={
          rollup ? (
            <span className="cc-mono text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
              {rollup.correctAtLatest}/{rollup.requiredItems} correct required
              {rollup.scoredAgreementPct !== null && (
                <> · reader agreement {rollup.scoredAgreementPct}%</>
              )}
            </span>
          ) : undefined
        }
      />

      {latestScore && (
        <p className="mb-4 mt-1 text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
          <strong style={{ color: 'var(--cc-ink)' }}>
            {latestScore.requiredCorrect}/{latestScore.requiredTotal} required items correct
          </strong>{' '}
          on the most recent call.
        </p>
      )}

      <ul className={latestScore ? '' : 'mt-4'}>
        {results.map((row) => {
          const isOpen = expanded === row.id;
          const scoredOutcome = rollupByItem.get(row.itemKey)?.scoredOutcome ?? null;
          const readerGlyph =
            scoredOutcome === 'correct' ? '✓' : scoredOutcome === 'partial' ? '◐' : '✗';
          return (
            <li
              key={row.id}
              className="border-b py-3 first:pt-0 last:border-0 last:pb-0"
              style={{ borderColor: 'var(--cc-line)' }}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="break-words text-[15px] font-semibold leading-snug" style={{ color: 'var(--cc-ink)' }}>
                    {humanizeItemKey(row.itemKey)}
                  </p>
                  <p className="cc-mono mt-0.5 text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
                    {formatWhen(row.createdAt)}
                    {row.attempts > 1 && ` · ${row.attempts} attempts`}
                    {row.reTaught && ' · re-taught'}
                  </p>
                </div>
                <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
                  {scoredOutcome && scoredOutcome !== row.outcome && (
                    <span
                      className="cc-mono inline-flex items-center rounded-full font-bold"
                      style={{
                        color: '#B57A43',
                        background: '#F8EADB',
                        fontSize: 12,
                        padding: '3px 9px',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      reader: {readerGlyph}
                    </span>
                  )}
                  <OutcomePill outcome={row.outcome} />
                </div>
              </div>

              {row.patientWords && (
                <button
                  type="button"
                  onClick={() => setExpanded(isOpen ? null : row.id)}
                  className="mt-1.5 text-left text-[13px] font-semibold underline-offset-2 hover:underline"
                  style={{ color: 'var(--cc-sky-deep)' }}
                  aria-expanded={isOpen}
                >
                  {isOpen ? 'Hide what they said' : 'What they said'}
                </button>
              )}

              {isOpen && row.patientWords && (
                <blockquote
                  className="mt-2 rounded-xl px-4 py-3 text-sm italic leading-relaxed"
                  style={{ background: 'var(--cc-sky-bg)', color: 'var(--cc-ink)' }}
                >
                  “{row.patientWords}”
                  {row.missingConcepts && row.missingConcepts.length > 0 && (
                    <span className="mt-1.5 block text-[13px] font-medium not-italic" style={{ color: '#D2553F' }}>
                      Still missing: {row.missingConcepts.join('; ')}
                    </span>
                  )}
                </blockquote>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );

  return wrapper ? wrapper(card) : card;
}

export default ComprehensionCard;
