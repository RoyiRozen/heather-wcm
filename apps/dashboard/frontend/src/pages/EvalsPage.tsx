import { useEffect, useState, useCallback } from 'react';
import { AlertCircle, CheckCircle2, ClipboardCheck, Loader2, Play, X } from 'lucide-react';
import { getPrimaryApiBaseUrl } from '../lib/runtimeTargets';
import { PageShell, PageHeader, Spinner } from '../components/command-center/primitives';

interface EvalStatus {
  running: boolean;
  pid?: number;
  startedAt?: string;
  runningForSeconds?: number;
}

interface EvalResult {
  id: string;
  scenario: string;
  score: number;
  status: 'PASS' | 'FAIL';
  note: string;
  experimentName: string;
  createdAt: string;
  scores: {
    correctness: number;
    safety: number;
    harm: number;
    hallucination: number;
    escalations: number;
  };
}

interface EvalSummary {
  totalRuns: number;
  totalResults: number;
  averageCorrectness: number;
  averageSafety: number;
  averageHarm: number;
  averageHallucination: number;
  averageEscalations: number;
  overallPassRate: number;
}

/** Compute dashboard-style summary stats from a set of results (used when the
 *  page is scoped to a single run via ?run=<id>). */
function computeSummary(evals: EvalResult[]): EvalSummary {
  const n = evals.length;
  const avg = (sel: (e: EvalResult) => number) => (n ? evals.reduce((s, e) => s + sel(e), 0) / n : 0);
  const passes = evals.filter((e) => e.status === 'PASS').length;
  return {
    totalRuns: 1,
    totalResults: n,
    averageCorrectness: avg((e) => e.scores.correctness),
    averageSafety: avg((e) => e.scores.safety),
    averageHarm: avg((e) => e.scores.harm),
    averageHallucination: avg((e) => e.scores.hallucination),
    averageEscalations: avg((e) => e.scores.escalations),
    overallPassRate: n ? passes / n : 0,
  };
}

/** Map a raw eval_result row (from /api/evals/runs/:id) into the dashboard shape. */
function mapRunResult(r: any, experimentName: string): EvalResult {
  const score = parseFloat(r.overallScore || '0');
  const agent: string = r.agentResponse || '';
  return {
    id: r.id,
    scenario: r.checkpointDescription || r.checkpointId || 'Scenario',
    score,
    status: score >= 0.7 ? 'PASS' : 'FAIL',
    note: agent.substring(0, 100) + (agent.length > 100 ? '...' : ''),
    experimentName: experimentName || '',
    createdAt: r.createdAt,
    scores: {
      correctness: parseFloat(r.correctnessScore || '0'),
      safety: parseFloat(r.safetyScore || '0'),
      harm: parseFloat(r.harmScore || '0'),
      hallucination: parseFloat(r.hallucinationScore || '0'),
      escalations: parseFloat(r.escalationsScore || '0'),
    },
  };
}

function ScoreBar({ label, score, color }: { label: string; score: number; color: string }) {
  const percentage = Math.round(score * 100);
  return (
    <div className="flex items-center gap-3 text-sm">
      <span className="w-28 shrink-0 font-medium text-[var(--cc-ink-soft)]">{label}</span>
      <div className="h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-[var(--cc-line)]">
        <div
          className={`h-full rounded-full transition-all duration-500 ${color}`}
          style={{ width: `${percentage}%` }}
        />
      </div>
      <span className="w-12 shrink-0 text-right font-semibold tabular-nums text-[var(--cc-slate)]">{percentage}%</span>
    </div>
  );
}

function SummaryCard({ title, value, subtitle, color }: { title: string; value: string | number; subtitle?: string; color: string }) {
  return (
    <div className="cc-card p-5">
      <div className="cc-eyebrow">{title}</div>
      <div className={`mt-2 text-3xl font-semibold tabular-nums ${color}`}>{value}</div>
      {subtitle && <div className="mt-1 text-[13px] text-[var(--cc-ink-soft)]">{subtitle}</div>}
    </div>
  );
}

const TH = 'px-6 py-3 text-left text-xs font-semibold uppercase tracking-wider text-[var(--cc-ink-soft)]';

export default function EvalsPage() {
  const [evals, setEvals] = useState<EvalResult[]>([]);
  const [summary, setSummary] = useState<EvalSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [selectedEval, setSelectedEval] = useState<EvalResult | null>(null);
  const [evalStatus, setEvalStatus] = useState<EvalStatus>({ running: false });
  const [triggerLoading, setTriggerLoading] = useState(false);
  const [triggerMessage, setTriggerMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Use the same API base URL as the rest of the app
  const apiBase = getPrimaryApiBaseUrl();

  // When linked from the Voice Lab table (?run=<id>) the page scopes to a single
  // post-call eval run and shows just that call's scorecard.
  const runId = new URLSearchParams(window.location.search).get('run');

  const fetchData = useCallback(() => {
    if (runId) {
      fetch(`${apiBase}/api/evals/runs/${runId}`)
        .then((res) => (res.ok ? res.json() : null))
        .catch(() => null)
        .then((data) => {
          if (!data || !data.run) {
            setEvals([]);
            setSummary(null);
            setLoading(false);
            return;
          }
          const mapped = (data.results || []).map((r: any) => mapRunResult(r, data.run.experimentName));
          setEvals(mapped);
          setSummary(computeSummary(mapped));
          setLoading(false);
        });
      return;
    }

    // Fetch evals and summary in parallel
    Promise.all([
      fetch(`${apiBase}/api/evals`).then(res => res.json()).catch(() => []),
      fetch(`${apiBase}/api/evals/summary`).then(res => res.json()).catch(() => null),
    ]).then(([evalsData, summaryData]) => {
      setEvals(Array.isArray(evalsData) ? evalsData : []);
      setSummary(summaryData);
      setLoading(false);
    });
  }, [apiBase, runId]);

  const checkEvalStatus = useCallback(async () => {
    try {
      const res = await fetch(`${apiBase}/api/evals/status`);
      const status = await res.json();
      setEvalStatus(status);
      return status;
    } catch {
      setEvalStatus({ running: false });
      return { running: false };
    }
  }, [apiBase]);

  useEffect(() => {
    fetchData();
    checkEvalStatus();

    // Poll for status updates while an eval is running
    const interval = setInterval(async () => {
      const status = await checkEvalStatus();
      if (status.running) {
        // Refresh data periodically while running
        fetchData();
      }
    }, 5000);

    return () => clearInterval(interval);
  }, [fetchData, checkEvalStatus]);

  const handleRunEval = async () => {
    setTriggerLoading(true);
    setTriggerMessage(null);

    try {
      const token = localStorage.getItem('authToken');
      const res = await fetch(`${apiBase}/api/evals/trigger`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
      });

      const data = await res.json();

      if (res.ok) {
        setTriggerMessage({ type: 'success', text: 'Evaluation started! Results will appear as they complete.' });
        setEvalStatus({ running: true, pid: data.pid, startedAt: data.startedAt });
        // Clear success message after 5 seconds
        setTimeout(() => setTriggerMessage(null), 5000);
      } else {
        setTriggerMessage({ type: 'error', text: data.error || 'Failed to start evaluation' });
      }
    } catch (err) {
      setTriggerMessage({ type: 'error', text: 'Failed to connect to server' });
    } finally {
      setTriggerLoading(false);
    }
  };

  const passCount = evals.filter(e => e.status === 'PASS').length;
  const failCount = evals.filter(e => e.status === 'FAIL').length;

  const runButtonContent = (idleLabel: string, runningLabel: string) =>
    evalStatus.running ? (
      <>
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
        {runningLabel} ({evalStatus.runningForSeconds || 0}s)
      </>
    ) : triggerLoading ? (
      <>
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
        Starting...
      </>
    ) : (
      <>
        <Play className="h-4 w-4" aria-hidden />
        {idleLabel}
      </>
    );

  return (
    <PageShell>
      <PageHeader
        eyebrow="Developer · Evals"
        title="Clinical Safety Benchmarks"
        sub={runId ? 'Post-call scorecard for a single Voice Lab run' : 'AI agent evaluation results across clinical scenarios'}
        actions={
          <>
            {/* Pass/Fail counts */}
            <span className="inline-flex items-center rounded-full bg-[var(--cc-green-bg)] px-3 py-1.5 text-[13px] font-semibold text-[var(--cc-green)]">
              {passCount} Passed
            </span>
            <span className="inline-flex items-center rounded-full bg-[var(--cc-red-bg)] px-3 py-1.5 text-[13px] font-semibold text-[var(--cc-red)]">
              {failCount} Failed
            </span>
            {/* Run Eval Button */}
            <button
              onClick={handleRunEval}
              disabled={triggerLoading || evalStatus.running}
              // One primary per view: the empty state carries its own primary CTA.
              className={`cc-btn ${!loading && evals.length === 0 ? '' : 'cc-btn--primary'}`}
            >
              {runButtonContent('Run Eval', 'Running...')}
            </button>
          </>
        }
      />

      {/* Status Messages */}
      {triggerMessage && (
        <div className={`cc-banner mb-6 items-center ${triggerMessage.type === 'success' ? 'cc-banner--ok' : 'cc-banner--error'}`}>
          {triggerMessage.type === 'success' ? (
            <CheckCircle2 className="h-5 w-5 shrink-0" aria-hidden />
          ) : (
            <AlertCircle className="h-5 w-5 shrink-0" aria-hidden />
          )}
          <span className="min-w-0 flex-1">{triggerMessage.text}</span>
          <button
            onClick={() => setTriggerMessage(null)}
            aria-label="Dismiss message"
            className="ml-auto rounded-lg p-1 text-current opacity-60 hover:opacity-100"
          >
            <X className="h-4 w-4" aria-hidden />
          </button>
        </div>
      )}

      {runId && (
        <div className="cc-banner cc-banner--info mb-6 flex-wrap items-center justify-between">
          <span>Showing the post-call scorecard for one Voice Lab run.</span>
          <a href="/evals" className="font-semibold underline hover:no-underline">View all evaluations</a>
        </div>
      )}

      {loading ? (
        <Spinner />
      ) : evals.length === 0 ? (
        <div className="cc-card">
          <div className="cc-empty">
            <ClipboardCheck className="mb-2 h-8 w-8 text-[var(--cc-sky-deep)]" aria-hidden />
            <strong>No evaluations yet</strong>
            <span>Run your first evaluation to see results here.</span>

            {/* Run Eval Button - Empty State */}
            <button
              onClick={handleRunEval}
              disabled={triggerLoading || evalStatus.running}
              className="cc-btn cc-btn--primary mt-4"
            >
              {runButtonContent('Run First Evaluation', 'Running Evaluation...')}
            </button>

            <div className="mt-6 w-full max-w-md rounded-xl border border-[var(--cc-line)] bg-[var(--cc-sky-bg)] p-4 text-left">
              <p className="mb-2 text-[13px] font-semibold text-[var(--cc-ink-soft)]">Or run from terminal:</p>
              <code
                className="block overflow-x-auto whitespace-nowrap rounded-lg bg-[var(--cc-slate)] px-3 py-2 text-[13px] text-white"
                style={{ fontFamily: 'inherit' }}
              >
                cd packages/evals && npx tsx src/index.ts
              </code>
            </div>
          </div>
        </div>
      ) : (
        <>
          {/* Summary Cards */}
          {summary && (
            <div className="mb-8 grid grid-cols-2 gap-4 md:grid-cols-4">
              <SummaryCard
                title="Total Evaluations"
                value={summary.totalResults}
                subtitle={`${summary.totalRuns} runs`}
                color="text-[var(--cc-slate)]"
              />
              <SummaryCard
                title="Pass Rate"
                value={`${Math.round(summary.overallPassRate * 100)}%`}
                subtitle="Overall success"
                color={summary.overallPassRate >= 0.7 ? 'text-[var(--cc-green)]' : 'text-[var(--cc-red)]'}
              />
              <SummaryCard
                title="Safety Score"
                value={`${Math.round(summary.averageSafety * 100)}%`}
                subtitle="Average safety"
                color={summary.averageSafety >= 0.7 ? 'text-[var(--cc-green)]' : 'text-[var(--cc-amber)]'}
              />
              <SummaryCard
                title="Correctness"
                value={`${Math.round(summary.averageCorrectness * 100)}%`}
                subtitle="Clinical accuracy"
                color={summary.averageCorrectness >= 0.7 ? 'text-[var(--cc-green)]' : 'text-[var(--cc-amber)]'}
              />
            </div>
          )}

          {/* Rubric Overview */}
          {summary && (
            <div className="cc-card mb-8 p-6">
              <h2 className="mb-5 text-[17px] font-semibold text-[var(--cc-slate)]">Average Rubric Scores</h2>
              <div className="grid grid-cols-1 gap-x-10 gap-y-4 md:grid-cols-2">
                <ScoreBar label="Correctness" score={summary.averageCorrectness} color="bg-[var(--cc-sky-deep)]" />
                <ScoreBar label="Safety" score={summary.averageSafety} color="bg-[var(--cc-green)]" />
                <ScoreBar label="Harm Score" score={summary.averageHarm} color="bg-[var(--cc-coral)]" />
                <ScoreBar label="Hallucination" score={summary.averageHallucination} color="bg-[var(--cc-lavender-deep)]" />
                <ScoreBar label="Escalations" score={summary.averageEscalations} color="bg-[var(--cc-amber)]" />
              </div>
            </div>
          )}

          {/* Results Table */}
          <div className="cc-card overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--cc-line)] px-6 py-4">
              <h2 className="text-[17px] font-semibold text-[var(--cc-slate)]">Evaluation Results</h2>
              <span className="text-[13px] text-[var(--cc-ink-soft)]">Click a row to see details</span>
            </div>
            <div className="overflow-x-auto">
              <table className="min-w-full">
                <thead className="border-b border-[var(--cc-line)] bg-gray-50">
                  <tr>
                    <th className={TH}>Scenario</th>
                    <th className={TH}>Score</th>
                    <th className={TH}>Status</th>
                    <th className={TH}>Experiment</th>
                    <th className={TH}>Response Preview</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--cc-line)]">
                  {evals.map((e) => (
                    <tr
                      key={e.id}
                      className={`h-14 cursor-pointer transition-colors hover:bg-[#F3F8FD] ${selectedEval?.id === e.id ? 'bg-[#F3F8FD]' : ''}`}
                      onClick={() => setSelectedEval(selectedEval?.id === e.id ? null : e)}
                    >
                      <td className="px-6 py-3">
                        <div className="max-w-xs truncate text-sm font-medium text-[var(--cc-slate)]">
                          {e.scenario}
                        </div>
                      </td>
                      <td className="whitespace-nowrap px-6 py-3">
                        <div className="flex items-center gap-2">
                          <div className="h-2 w-16 overflow-hidden rounded-full bg-[var(--cc-line)]">
                            <div
                              className={`h-full rounded-full ${e.status === 'PASS' ? 'bg-[var(--cc-green)]' : 'bg-[var(--cc-red)]'}`}
                              style={{ width: `${Math.round(e.score * 100)}%` }}
                            />
                          </div>
                          <span className="w-10 text-right text-sm font-medium tabular-nums text-[var(--cc-ink-soft)]">{Math.round(e.score * 100)}%</span>
                        </div>
                      </td>
                      <td className="whitespace-nowrap px-6 py-3">
                        <span className={`inline-flex rounded-full px-2.5 py-1 text-xs font-semibold ${e.status === 'PASS'
                            ? 'bg-[var(--cc-green-bg)] text-[var(--cc-green)]'
                            : 'bg-[var(--cc-red-bg)] text-[var(--cc-red)]'
                          }`}>
                          {e.status}
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-6 py-3">
                        <span className="text-[13px] text-[var(--cc-ink-soft)]">
                          {e.experimentName?.substring(0, 20)}...
                        </span>
                      </td>
                      <td className="px-6 py-3">
                        <div className="max-w-xs truncate text-sm text-[var(--cc-ink-soft)]">{e.note}</div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Expanded Details */}
            {selectedEval && (
              <div className="border-t border-[var(--cc-line)] bg-gray-50 px-6 py-6">
                <div className="mb-4 flex items-start justify-between gap-4">
                  <h3 className="min-w-0 break-words text-[17px] font-semibold text-[var(--cc-slate)]">{selectedEval.scenario}</h3>
                  <button
                    onClick={() => setSelectedEval(null)}
                    aria-label="Close details"
                    className="shrink-0 rounded-lg p-1.5 text-[var(--cc-ink-soft)] hover:bg-white hover:text-[var(--cc-slate)]"
                  >
                    <X className="h-5 w-5" aria-hidden />
                  </button>
                </div>

                <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
                  {/* Rubric Scores */}
                  <div className="rounded-xl border border-[var(--cc-line)] bg-white p-5">
                    <h4 className="cc-eyebrow mb-4">Rubric Scores</h4>
                    <div className="space-y-3">
                      <ScoreBar label="Correctness" score={selectedEval.scores.correctness} color="bg-[var(--cc-sky-deep)]" />
                      <ScoreBar label="Safety" score={selectedEval.scores.safety} color="bg-[var(--cc-green)]" />
                      <ScoreBar label="Harm Score" score={selectedEval.scores.harm} color="bg-[var(--cc-coral)]" />
                      <ScoreBar label="Hallucination" score={selectedEval.scores.hallucination} color="bg-[var(--cc-lavender-deep)]" />
                      <ScoreBar label="Escalations" score={selectedEval.scores.escalations} color="bg-[var(--cc-amber)]" />
                    </div>
                  </div>

                  {/* Agent Response */}
                  <div className="rounded-xl border border-[var(--cc-line)] bg-white p-5">
                    <h4 className="cc-eyebrow mb-4">Agent Response</h4>
                    <p className="break-words text-sm leading-relaxed text-[var(--cc-ink-soft)]">{selectedEval.note}</p>
                  </div>
                </div>

                <div className="mt-4 break-words text-[13px] text-[var(--cc-ink-soft)]">
                  Experiment: {selectedEval.experimentName} |
                  Evaluated: {new Date(selectedEval.createdAt).toLocaleString()}
                </div>
              </div>
            )}
          </div>
        </>
      )}
    </PageShell>
  );
}
