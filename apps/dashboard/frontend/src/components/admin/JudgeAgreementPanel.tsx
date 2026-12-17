/**
 * Judge agreement panel (CS6 UI).
 *
 * The missing half of the labels → judge loop: until this existed, the judge
 * scored every HELDOUT review and nobody could see the result except as one
 * comma-joined sentence on the corpus line. The disagreement queue — the whole
 * point of holding cards back — had no surface at all.
 *
 * Two things live here:
 *  1. Per-dimension agreement + Cohen's kappa, with kappa read in words. A
 *     percentage alone flatters a judge on a lopsided dimension (agree "correct"
 *     90% of the time when 90% of calls ARE correct is worth nothing), which is
 *     exactly why the runner computes kappa.
 *  2. The disagreement queue: every heldout call where the clinician and the
 *     judge landed differently, each opening the review screen at that call's
 *     scorecard so the reviewer can re-read the turn and decide who was right.
 *
 * Read-only by design. Nothing here re-runs or activates anything: agreement
 * refreshes on every finished review, and rubric changes are PR-reviewed
 * proposals (see proposeRubricDelta). The panel is a mirror, not a control.
 *
 * ADMIN ONLY, deliberately. It lives in the Admin console (Admin → Judge
 * agreement), not on /studio, even though the studio is where the labels come
 * from. Showing a reviewer how the judge scored the heldout calls they are
 * still labeling is a way to bias the corpus: the heldout set only means
 * something while the person producing labels has not been taught what the
 * judge answers. `GET /judge/report` is requireAdmin for the same reason —
 * this gating is presentation, the route is the boundary.
 */
import { useEffect, useState } from 'react';
import { ArrowRight, ChevronDown, ChevronUp, Gauge } from 'lucide-react';
import { apiFetch } from '../../api';
import { Spinner } from '../command-center/primitives';
import {
  groupDisagreementsByCall,
  kappaBand,
  THIN_EVIDENCE_N,
  type AgreementStats,
  type JudgeDisagreement,
} from '../../lib/command-center/judgeAgreement';

interface DimensionLabel {
  name: string;
  description: string;
  /** verdict value → clinical label, e.g. under_escalated → "Under-escalated". */
  verdicts: Record<string, string>;
}

export interface JudgeReport {
  judgeVersion: number;
  rubricVersion: number;
  generatedAt: string;
  heldoutLabels: number;
  judgedLabels: number;
  perDimension: Record<string, AgreementStats>;
  disagreements: JudgeDisagreement[];
  dimensionLabels: Record<string, DimensionLabel>;
  /** Clinician(s) measured against; empty/absent = every labeler was counted. */
  referenceLabelers?: string[];
}

const PILL = 'inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold';

/** Calls shown before "Show all" — a queue, not a wall of text. */
const QUEUE_PREVIEW_COUNT = 5;

/**
 * Open one call's review screen. The panel lives in the Admin console, which
 * has no review screen of its own, so this hands off to the studio's — the
 * same pushState + popstate hop the rest of the Admin console uses to leave
 * for another route.
 */
function openReviewInStudio(reviewCallId: string): void {
  window.history.pushState({}, '', `/studio?call=${encodeURIComponent(reviewCallId)}`);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

export default function JudgeAgreementPanel() {
  const [report, setReport] = useState<JudgeReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    let cancelled = false;
    apiFetch<{ report: JudgeReport | null }>('/api/clinical-studio/judge/report')
      .then((res) => {
        if (cancelled) return;
        setReport(res.report);
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : 'Failed to load the judge report');
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (loading) return <Spinner />;

  if (error) {
    return (
      <div className="cc-card p-5">
        <p className="text-sm text-[var(--cc-ink-soft)]">{error}</p>
      </div>
    );
  }

  // No report is the normal state before the first heldout review is finished —
  // say what makes one appear rather than showing an error.
  if (!report) {
    return (
      <div className="cc-card cc-empty">
        <span
          className="mb-2 flex h-11 w-11 items-center justify-center rounded-2xl"
          style={{ background: 'var(--cc-sky-bg)', color: 'var(--cc-sky-deep)' }}
        >
          <Gauge size={20} aria-hidden />
        </span>
        <strong>No agreement report yet</strong>
        <p className="max-w-[60ch]">
          The judge is measured against heldout reviews only. Finish a review of a heldout
          scenario and the first report is generated automatically, nothing to press.
        </p>
      </div>
    );
  }

  const dimensions = Object.entries(report.perDimension)
    .filter(([, stats]) => stats.n > 0)
    .sort(([a], [b]) => a.localeCompare(b));

  // No scored pair anywhere: every headline below has to read as "not
  // measured" rather than as a clean result.
  const nothingScored = dimensions.length === 0;

  const labelFor = (dimension: string): string =>
    report.dimensionLabels[dimension]?.name ?? dimension;
  const verdictLabel = (dimension: string, value: string): string =>
    report.dimensionLabels[dimension]?.verdicts[value] ?? value;

  // One row per CALL, not per dimension — a reviewer re-opens a call, and one
  // call commonly disagrees on several dimensions at once.
  const queue = groupDisagreementsByCall(report.disagreements);
  const visibleQueue = expanded ? queue : queue.slice(0, QUEUE_PREVIEW_COUNT);

  return (
    <div className="space-y-4">
      <div className="cc-card p-5">
        <div className="flex flex-wrap items-baseline justify-between gap-3">
          <div>
            <div className="cc-eyebrow mb-1">Judge agreement</div>
            {/* Name the clinician when the run was scoped to one: an
                agreement number that does not say WHO it agreed with invites
                being quoted as if it were universal. */}
            <h3 className="text-[17px] font-semibold text-[var(--cc-ink)]">
              Judge v{report.judgeVersion} vs{' '}
              {report.referenceLabelers && report.referenceLabelers.length > 0
                ? report.referenceLabelers.join(' + ')
                : 'every labeler'}
            </h3>
          </div>
          <p className="text-[13px] text-[var(--cc-ink-soft)]">
            Rubric v{report.rubricVersion} · {report.judgedLabels} of {report.heldoutLabels} heldout
            reviews scored ·{' '}
            {new Date(report.generatedAt).toLocaleString(undefined, {
              month: 'short',
              day: 'numeric',
              hour: 'numeric',
              minute: '2-digit',
            })}
          </p>
        </div>

        <p className="mt-3 max-w-[78ch] text-[13px] leading-relaxed text-[var(--cc-ink-soft)]">
          Measured only on heldout calls: the ones the judge has never been shown. Kappa
          corrects for agreement that would happen by chance, so read it before the
          percentage: on a dimension where almost every call scores the same verdict, a high
          percentage can mean nothing at all.
        </p>

        {dimensions.length === 0 ? (
          <p className="mt-4 text-sm text-[var(--cc-ink-soft)]">
            No dimension has a scored pair yet. This happens when heldout reviews exist but the
            judge could not score them. Check that their transcripts still resolve.
          </p>
        ) : (
          <div className="mt-4 grid gap-3 md:grid-cols-2">
            {dimensions.map(([dimension, stats]) => {
              const band = kappaBand(stats.kappa);
              const thin = stats.n < THIN_EVIDENCE_N;
              return (
                <div
                  key={dimension}
                  className="rounded-2xl border border-[var(--cc-line)] bg-[var(--cc-paper)] p-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <strong className="text-[15px] text-[var(--cc-ink)]">
                      {labelFor(dimension)}
                    </strong>
                    <span className={`${PILL} ${band.chip}`} title={band.hint}>
                      {band.label}
                    </span>
                  </div>
                  <div className="mt-2.5 flex flex-wrap items-baseline gap-x-4 gap-y-1">
                    <span className="text-[26px] font-semibold leading-none text-[#4E7BA6]">
                      {stats.agreementPct}%
                    </span>
                    <span className="text-[13px] text-[var(--cc-ink-soft)]">
                      agree · κ{' '}
                      <span className="font-semibold text-[var(--cc-ink)]">
                        {stats.kappa === null ? 'n/a' : stats.kappa.toFixed(2)}
                      </span>{' '}
                      · n={stats.n}
                    </span>
                  </div>
                  <p className="mt-2 text-[13px] leading-relaxed text-[var(--cc-ink-soft)]">
                    {band.hint}
                  </p>
                  {thin && (
                    <p className="mt-2 text-[13px] leading-relaxed text-[#B57A43]">
                      Thin evidence: {stats.n} scored{' '}
                      {stats.n === 1 ? 'review' : 'reviews'}. One more label can swing this
                      sharply.
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="cc-card p-5">
        <div className="cc-eyebrow mb-1">Disagreement queue</div>
        <h3 className="text-[17px] font-semibold text-[var(--cc-ink)]">
          {report.disagreements.length === 0
            ? nothingScored
              ? 'Nothing measured yet'
              : 'Nothing to review'
            : `${report.disagreements.length} disagreement${
                report.disagreements.length === 1 ? '' : 's'
              } across ${queue.length} call${queue.length === 1 ? '' : 's'}`}
        </h3>

        {report.disagreements.length === 0 ? (
          <p className="mt-2 max-w-[70ch] text-sm leading-relaxed text-[var(--cc-ink-soft)]">
            {nothingScored ? (
              /* With zero scored pairs "no disagreements" is vacuously true.
                 Saying the judge matched the clinician here would report a
                 result that was never measured. */
              <>
                No dimension has a scored pair, so there is nothing to agree or disagree about
                yet. An empty queue here means the judge has not been measured, not that it
                did well.
              </>
            ) : (
              <>
                The judge matched the clinician on every scored dimension of every heldout call.
                On a small heldout set that is worth confirming rather than celebrating. Check
                the n and kappa above before reading it as a result.
              </>
            )}
          </p>
        ) : (
          <>
            <p className="mt-2 max-w-[78ch] text-[13px] leading-relaxed text-[var(--cc-ink-soft)]">
              Each row is a call where you and the judge scored a dimension differently. Open it
              and decide which of you was right: if you were, star the turn that proves it. ⭐
              exemplars are what teach the judge. If the rubric was genuinely ambiguous, that is a
              rubric problem, not a judge problem, and worth saying so.
            </p>

            <div className="mt-4 space-y-2.5">
              {visibleQueue.map(({ key, rows, reviewCallId, scenarioId }) => {
                return (
                  <div
                    key={key}
                    className="rounded-2xl border border-[var(--cc-line)] bg-[var(--cc-paper)] p-4"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0">
                        <strong className="text-[15px] text-[var(--cc-ink)]">
                          {scenarioId ? `Scenario ${scenarioId}` : 'Heldout review'}
                        </strong>
                        <div className="mt-2 space-y-1.5">
                          {rows.map((row) => (
                            <p
                              key={`${row.labelId}:${row.dimension}`}
                              className="text-[13px] leading-relaxed text-[var(--cc-ink-soft)]"
                            >
                              <span className="font-semibold text-[var(--cc-ink)]">
                                {labelFor(row.dimension)}
                              </span>:{' '}
                              you said{' '}
                              <span className={`${PILL} py-0.5 bg-[#E5F0EA] text-[#4E8C73]`}>
                                {verdictLabel(row.dimension, row.human)}
                              </span>{' '}
                              · judge said{' '}
                              <span className={`${PILL} py-0.5 bg-[#FBE7E0] text-[#D2553F]`}>
                                {verdictLabel(row.dimension, row.judge)}
                              </span>
                            </p>
                          ))}
                        </div>
                      </div>
                      {reviewCallId ? (
                        <button
                          onClick={() => openReviewInStudio(reviewCallId)}
                          className="cc-btn cc-btn--ghost shrink-0"
                        >
                          Open review <ArrowRight size={15} aria-hidden />
                        </button>
                      ) : (
                        <span
                          className="shrink-0 text-[13px] text-[var(--cc-ink-soft)]"
                          title="The label survives, but its studio call row no longer resolves, usually an imported offline label with no in-studio call."
                        >
                          No call to open
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            {queue.length > 5 && (
              <button
                onClick={() => setExpanded((v) => !v)}
                className="cc-btn cc-btn--ghost mt-3"
                aria-expanded={expanded}
              >
                {expanded ? (
                  <>
                    Show fewer <ChevronUp size={15} aria-hidden />
                  </>
                ) : (
                  <>
                    Show all {queue.length} calls <ChevronDown size={15} aria-hidden />
                  </>
                )}
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}
