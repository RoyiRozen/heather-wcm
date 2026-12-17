import { useEffect, useState } from 'react';
import { AlertCircle, FileText, RefreshCw, X } from 'lucide-react';
import { getPrimaryApiBaseUrl } from '../lib/runtimeTargets';
import { PageShell, PageHeader, Spinner } from '../components/command-center/primitives';

interface LangSmithSession {
  id: string;
  name: string;
  start_time: string;
  end_time?: string | null;
  description?: string | null;
  reference_dataset_id?: string | null;
  run_count?: number | null;
  total_tokens?: number | null;
  error_rate?: number | null;
  test_run_number?: number;
  extra?: {
    metadata?: {
      git?: {
        branch?: string;
        commit?: string;
        dirty?: boolean;
      };
      dataset_version?: string;
      num_repetitions?: number;
    };
  };
}

interface LangSmithRun {
  id: string;
  name?: string;
  inputs?: Record<string, any>;
  outputs?: Record<string, any>;
  feedback_stats?: Record<string, { avg: number; count: number }>;
  error?: string;
  status?: string;
  start_time: string;
  end_time?: string;
}

const TH = 'px-6 py-3 text-left text-xs font-semibold uppercase tracking-wider text-[var(--cc-ink-soft)]';
const DT = 'text-xs font-medium text-[var(--cc-ink-soft)]';
const DD = 'mt-0.5 text-sm text-[var(--cc-slate)]';

function getLangSmithApiBase(): string {
  if (typeof window === 'undefined') return '';
  return getPrimaryApiBaseUrl();
}

export default function LangSmithPage() {
  const [sessions, setSessions] = useState<LangSmithSession[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedSession, setSelectedSession] = useState<LangSmithSession | null>(null);
  const [sessionRuns, setSessionRuns] = useState<LangSmithRun[]>([]);
  const [loadingRuns, setLoadingRuns] = useState(false);
  const [limit, setLimit] = useState(20);

  const apiBase = getLangSmithApiBase();

  const fetchSessions = async () => {
    setLoading(true);
    setError(null);

    try {
      const response = await fetch(`${apiBase}/api/langsmith/sessions?limit=${limit}`);

      if (!response.ok) {
        const errorData = await response.json();
        throw new Error(errorData.error || 'Failed to fetch sessions');
      }

      const data = await response.json();
      setSessions(Array.isArray(data) ? data : []);
    } catch (err: any) {
      setError(err.message || 'Failed to fetch LangSmith sessions');
      console.error('Error fetching LangSmith sessions:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchSessions();
  }, [limit]);

  const fetchSessionRuns = async (sessionId: string) => {
    setLoadingRuns(true);
    try {
      const response = await fetch(`${apiBase}/api/langsmith/sessions/${sessionId}/runs?limit=100`);

      if (!response.ok) {
        throw new Error('Failed to fetch runs');
      }

      const data = await response.json();
      setSessionRuns(data.runs || []);
    } catch (err: any) {
      console.error('Error fetching session runs:', err);
      setSessionRuns([]);
    } finally {
      setLoadingRuns(false);
    }
  };

  const handleSessionClick = async (session: LangSmithSession) => {
    if (selectedSession?.id === session.id) {
      setSelectedSession(null);
      setSessionRuns([]);
    } else {
      setSelectedSession(session);
      await fetchSessionRuns(session.id);
    }
  };

  const formatDate = (dateString?: string) => {
    if (!dateString) return 'N/A';
    return new Date(dateString).toLocaleString();
  };

  return (
    <PageShell>
      <PageHeader
        eyebrow="Developer · LangSmith"
        title="LangSmith Experiments"
        sub="Latest evaluation sessions from LangSmith"
        actions={
          <>
            <select
              value={limit}
              onChange={(e) => setLimit(Number(e.target.value))}
              aria-label="Number of sessions"
              className="cc-btn cursor-pointer pr-8"
            >
              <option value={10}>10 sessions</option>
              <option value={20}>20 sessions</option>
              <option value={50}>50 sessions</option>
              <option value={100}>100 sessions</option>
            </select>
            <button onClick={fetchSessions} disabled={loading} className="cc-btn">
              <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} aria-hidden />
              Refresh
            </button>
          </>
        }
      />

      {loading && sessions.length === 0 ? (
        <Spinner />
      ) : error ? (
        <div className="cc-banner cc-banner--error items-center" role="alert">
          <AlertCircle className="h-5 w-5 shrink-0" aria-hidden />
          <div className="min-w-0 flex-1">
            <div className="font-semibold">Error loading sessions</div>
            <div className="break-words">{error}</div>
          </div>
          <button onClick={fetchSessions} className="cc-btn cc-btn--sm shrink-0">
            Try again
          </button>
        </div>
      ) : sessions.length === 0 ? (
        <div className="cc-card">
          <div className="cc-empty">
            <FileText className="mb-2 h-8 w-8 text-[var(--cc-sky-deep)]" aria-hidden />
            <strong>No sessions found</strong>
            <span>No LangSmith evaluation sessions available yet.</span>
          </div>
        </div>
      ) : (
        <div className="cc-card overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--cc-line)] px-6 py-4">
            <h2 className="text-[17px] font-semibold text-[var(--cc-slate)]">Recent Sessions ({sessions.length})</h2>
            <span className="text-[13px] text-[var(--cc-ink-soft)]">Click a row to see details</span>
          </div>
          <div className="overflow-x-auto">
            <table className="min-w-full">
              <thead className="border-b border-[var(--cc-line)] bg-gray-50">
                <tr>
                  <th className={TH}>Session Name</th>
                  <th className={TH}>Test Run #</th>
                  <th className={TH}>Git Branch</th>
                  <th className={`${TH} !text-right`}>Error Rate</th>
                  <th className={`${TH} !text-right`}>Total Tokens</th>
                  <th className={TH}>Created</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--cc-line)]">
                {sessions.map((session) => (
                  <tr
                    key={session.id}
                    className={`h-14 cursor-pointer transition-colors hover:bg-[#F3F8FD] ${selectedSession?.id === session.id ? 'bg-[#F3F8FD]' : ''}`}
                    onClick={() => handleSessionClick(session)}
                  >
                    <td className="px-6 py-3">
                      <div className="max-w-xs truncate text-sm font-medium text-[var(--cc-slate)]">
                        {session.name}
                      </div>
                      {session.description && (
                        <div className="max-w-xs truncate text-[13px] text-[var(--cc-ink-soft)]">{session.description}</div>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-6 py-3">
                      <span className="text-sm tabular-nums text-[var(--cc-ink-soft)]">#{session.test_run_number || 'N/A'}</span>
                    </td>
                    <td className="whitespace-nowrap px-6 py-3">
                      <span className="text-sm text-[var(--cc-ink-soft)]">
                        {session.extra?.metadata?.git?.branch || 'N/A'}
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-6 py-3 text-right">
                      <span className="text-sm tabular-nums text-[var(--cc-ink-soft)]">
                        {session.error_rate !== null && session.error_rate !== undefined
                          ? `${(session.error_rate * 100).toFixed(1)}%`
                          : 'N/A'}
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-6 py-3 text-right text-sm tabular-nums text-[var(--cc-ink-soft)]">
                      {session.total_tokens ? session.total_tokens.toLocaleString() : 'N/A'}
                    </td>
                    <td className="whitespace-nowrap px-6 py-3 text-sm text-[var(--cc-ink-soft)]">
                      {formatDate(session.start_time)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Expanded Details */}
          {selectedSession && (
            <div className="border-t border-[var(--cc-line)] bg-gray-50 px-6 py-6">
              <div className="mb-4 flex items-start justify-between gap-4">
                <h3 className="text-[17px] font-semibold text-[var(--cc-slate)]">Session Details</h3>
                <button
                  onClick={() => {
                    setSelectedSession(null);
                    setSessionRuns([]);
                  }}
                  aria-label="Close details"
                  className="shrink-0 rounded-lg p-1.5 text-[var(--cc-ink-soft)] hover:bg-white hover:text-[var(--cc-slate)]"
                >
                  <X className="h-5 w-5" aria-hidden />
                </button>
              </div>

              <div className="mb-6 grid grid-cols-1 gap-6 md:grid-cols-2">
                {/* Metadata */}
                <div className="rounded-xl border border-[var(--cc-line)] bg-white p-5">
                  <h4 className="cc-eyebrow mb-4">Metadata</h4>
                  <dl className="space-y-3">
                    <div>
                      <dt className={DT}>Session ID</dt>
                      <dd className={`${DD} break-all`}>{selectedSession.id}</dd>
                    </div>
                    <div>
                      <dt className={DT}>Session Name</dt>
                      <dd className={`${DD} break-words`}>{selectedSession.name}</dd>
                    </div>
                    {selectedSession.reference_dataset_id && (
                      <div>
                        <dt className={DT}>Dataset ID</dt>
                        <dd className={`${DD} break-all`}>{selectedSession.reference_dataset_id}</dd>
                      </div>
                    )}
                    <div>
                      <dt className={DT}>Test Run Number</dt>
                      <dd className={DD}>#{selectedSession.test_run_number || 'N/A'}</dd>
                    </div>
                    {selectedSession.run_count !== null && (
                      <div>
                        <dt className={DT}>Run Count</dt>
                        <dd className={DD}>{selectedSession.run_count}</dd>
                      </div>
                    )}
                  </dl>
                </div>

                {/* Git & Performance Info */}
                <div className="rounded-xl border border-[var(--cc-line)] bg-white p-5">
                  <h4 className="cc-eyebrow mb-4">Performance & Git Info</h4>
                  <dl className="space-y-3">
                    {selectedSession.extra?.metadata?.git && (
                      <>
                        <div>
                          <dt className={DT}>Git Branch</dt>
                          <dd className={`${DD} break-words`}>{selectedSession.extra.metadata.git.branch || 'N/A'}</dd>
                        </div>
                        <div>
                          <dt className={DT}>Git Commit</dt>
                          <dd className={DD}>{selectedSession.extra.metadata.git.commit?.substring(0, 8) || 'N/A'}</dd>
                        </div>
                        <div>
                          <dt className={DT}>Working Tree</dt>
                          <dd className={DD}>{selectedSession.extra.metadata.git.dirty ? 'Dirty' : 'Clean'}</dd>
                        </div>
                      </>
                    )}
                    {selectedSession.error_rate !== null && selectedSession.error_rate !== undefined && (
                      <div>
                        <dt className={DT}>Error Rate</dt>
                        <dd className={`${DD} tabular-nums`}>{(selectedSession.error_rate * 100).toFixed(2)}%</dd>
                      </div>
                    )}
                    {selectedSession.total_tokens && (
                      <div>
                        <dt className={DT}>Total Tokens</dt>
                        <dd className={`${DD} tabular-nums`}>{selectedSession.total_tokens.toLocaleString()}</dd>
                      </div>
                    )}
                    {selectedSession.extra?.metadata?.num_repetitions && (
                      <div>
                        <dt className={DT}>Repetitions</dt>
                        <dd className={DD}>{selectedSession.extra.metadata.num_repetitions}</dd>
                      </div>
                    )}
                  </dl>
                </div>
              </div>

              {/* Evaluation Scores */}
              <div className="rounded-xl border border-[var(--cc-line)] bg-white p-5">
                <h4 className="cc-eyebrow mb-4">Evaluation Scores</h4>

                {loadingRuns ? (
                  <div className="[&>div]:py-6">
                    <Spinner />
                  </div>
                ) : sessionRuns.length === 0 ? (
                  <p className="text-sm text-[var(--cc-ink-soft)]">No runs found for this session.</p>
                ) : (
                  <div className="space-y-4">
                    {/* Score Summary */}
                    {(() => {
                      const allScores: Record<string, number[]> = {};
                      sessionRuns.forEach(run => {
                        if (run.feedback_stats) {
                          Object.entries(run.feedback_stats).forEach(([key, stats]) => {
                            if (!allScores[key]) allScores[key] = [];
                            allScores[key].push(stats.avg);
                          });
                        }
                      });

                      if (Object.keys(allScores).length === 0) {
                        return <p className="text-sm text-[var(--cc-ink-soft)]">No feedback scores available.</p>;
                      }

                      return (
                        <div className="mb-4 grid grid-cols-[repeat(auto-fill,minmax(160px,1fr))] gap-4">
                          {Object.entries(allScores).map(([key, values]) => {
                            const avg = values.reduce((a, b) => a + b, 0) / values.length;
                            return (
                              <div key={key} className="min-w-0 rounded-xl bg-[var(--cc-sky-bg)] p-4">
                                <div className="truncate text-[13px] font-medium text-[var(--cc-ink-soft)]" title={key}>{key}</div>
                                <div className="mt-1 text-2xl font-semibold tabular-nums text-[var(--cc-sky-deep)]">
                                  {avg.toFixed(2)}
                                </div>
                                <div className="text-xs text-[var(--cc-ink-soft)]">{values.length} runs</div>
                              </div>
                            );
                          })}
                        </div>
                      );
                    })()}

                    {/* Individual Run Scores */}
                    <div className="border-t border-[var(--cc-line)] pt-4">
                      <h5 className="cc-eyebrow mb-3">Individual Runs</h5>
                      <div className="cc-scroll max-h-96 space-y-2 overflow-y-auto">
                        {sessionRuns.map((run, idx) => (
                          <div key={run.id} className="rounded-xl bg-gray-50 p-4 text-[13px]">
                            <div className="mb-2 flex items-start justify-between gap-3">
                              <div className="min-w-0 break-words text-sm font-semibold text-[var(--cc-slate)]">
                                Run {idx + 1} {run.name && `- ${run.name}`}
                              </div>
                              {run.error && (
                                <span className="shrink-0 rounded-full bg-[var(--cc-red-bg)] px-2.5 py-0.5 text-xs font-semibold text-[var(--cc-red)]">Error</span>
                              )}
                            </div>
                            {run.feedback_stats && Object.keys(run.feedback_stats).length > 0 ? (
                              <div className="grid grid-cols-1 gap-x-8 gap-y-1.5 sm:grid-cols-2">
                                {Object.entries(run.feedback_stats).map(([key, stats]) => (
                                  <div key={key} className="flex justify-between gap-3">
                                    <span className="min-w-0 truncate text-[var(--cc-ink-soft)]">{key}:</span>
                                    <span className="font-semibold tabular-nums text-[var(--cc-slate)]">{stats.avg.toFixed(2)}</span>
                                  </div>
                                ))}
                              </div>
                            ) : (
                              <div className="text-[var(--cc-ink-soft)]">No scores</div>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </PageShell>
  );
}
