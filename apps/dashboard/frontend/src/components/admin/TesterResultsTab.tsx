/**
 * Admin console → "Tester results" (FEATURE_TESTER_WORKFLOW).
 *
 * Everyone who opened the public /try link: where they are in the flow, how
 * they scored each call, and (on a row) their answers and the transcript with
 * the lines they graded. "Export labels" downloads the finished calls in the
 * Clinical Studio label shape. API: GET /api/tester/admin/*.
 */
import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Download, RefreshCw } from 'lucide-react';
import { api, apiFetch } from '../../api';
import { getPrimaryApiBaseUrl } from '../../lib/runtimeTargets';
import { severityMeta } from '../../lib/tester/flow';
import type {
  TesterAlertView,
  TesterAnnotation,
  TesterAnswers,
  TesterCallStep,
  TesterStage,
  TesterTier,
  TesterTranscriptTurn,
} from '../../lib/tester/types';
import { AlertsSummary } from '../tester/Alerts';

interface AdminCall {
  id: string;
  step: TesterCallStep;
  attempt: number;
  status: 'in_progress' | 'ready' | 'failed';
  overall: number | null;
  feedbackStatus: 'none' | 'draft' | 'complete';
  annotations: number;
  transcriptId: string | null;
  actualTier: TesterTier;
  expectedTier: string | null;
}

interface AdminRow {
  id: string;
  firstName: string;
  lastName: string | null;
  role: string;
  /** The case this run played, e.g. "Diarrhea, Poor quality" (Dec 2, 2026). */
  caseLabel?: string;
  phoneLast4: string;
  email: string | null;
  stage: TesterStage;
  createdAt: string;
  completedAt: string | null;
  patientId: string | null;
  calls: AdminCall[];
  finalFeedback: TesterAnswers;
}

interface AdminTranscript {
  alerts: TesterAlertView[];
  turns: TesterTranscriptTurn[];
  annotations: TesterAnnotation[];
  answers: TesterAnswers;
  verdicts: Record<string, string>;
  overall: number | null;
  wouldHaveSaidText: string | null;
}

const STAGE_LABEL: Record<TesterStage, string> = {
  case: 'Reading the case',
  call1: 'On call 1',
  feedback1: 'Answering about call 1',
  call2: 'Before or on call 2',
  feedback2: 'Answering about call 2',
  wrapup: 'Reviewing transcripts',
  done: 'Finished',
};

const ROLE_LABEL: Record<string, string> = {
  physician: 'Physician',
  nurse: 'Nurse',
  advanced_practice: 'NP or PA',
  care_manager: 'Care manager',
  other_clinician: 'Other clinician',
  not_clinician: 'Not a clinician',
  other: 'Other',
};

const STEP_LABEL: Record<TesterCallStep, string> = { teach_back: 'Call 1 · Teach-back', follow_up: 'Call 2 · Check-in' };

const TIER_WORD: Record<string, string> = { none: 'no alert', yellow: 'yellow', red: 'red' };

/** "4 of 5 · alert: yellow (tester said red)", or "Not yet". */
function callCell(call: AdminCall | null): string {
  if (!call) return 'Not yet';
  const score = call.overall ? `${call.overall} of 5` : 'Done';
  const raised = `raised ${TIER_WORD[call.actualTier] ?? call.actualTier}`;
  const expected = call.expectedTier ? `, tester said ${TIER_WORD[call.expectedTier] ?? call.expectedTier}` : '';
  return `${score} · ${raised}${expected}`;
}

function words(value: unknown): string {
  if (Array.isArray(value)) return value.map((entry) => String(entry).replace(/_/g, ' ')).join(', ');
  return String(value ?? '').replace(/_/g, ' ');
}

/** An answer's label. Dec 7, 2026: a question's note and the call notes read as such. */
function answerLabel(key: string): string {
  if (key === 'call_notes') return 'Notes during the call';
  if (key.endsWith('__note')) return `${words(key.slice(0, -'__note'.length))} (note)`;
  return words(key);
}

/** The finished call of a step a reviewer should read: the newest with a transcript. */
function finishedCall(row: AdminRow, step: TesterCallStep): AdminCall | null {
  const ready = row.calls.filter((call) => call.step === step && call.status === 'ready');
  return ready.length > 0 ? ready[ready.length - 1] : null;
}

function CallDetail({ call }: { call: AdminCall }) {
  const [data, setData] = useState<AdminTranscript | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    apiFetch<AdminTranscript>(`/api/tester/admin/calls/${call.id}/transcript`)
      .then((result) => {
        if (!cancelled) setData(result);
      })
      .catch(() => {
        if (!cancelled) setError('This transcript could not be loaded.');
      });
    return () => {
      cancelled = true;
    };
  }, [call.id]);

  if (error) return <p className="text-sm" style={{ color: 'var(--cc-coral-deep, #D2553F)' }}>{error}</p>;
  if (!data) return <p className="text-sm" style={{ color: 'var(--cc-ink-soft)' }}>Loading…</p>;

  const answers = Object.entries(data.answers).filter(([key]) => key !== 'overall');
  return (
    <div>
      <div className="flex flex-wrap gap-x-6 gap-y-1 text-sm" style={{ color: 'var(--cc-ink)' }}>
        <span>
          <span className="font-semibold">Overall:</span> {data.overall ?? 'not rated'}
          {data.overall ? ' of 5' : ''}
        </span>
        {answers.map(([key, value]) => (
          <span key={key}>
            <span className="font-semibold">{answerLabel(key)}:</span> {key.endsWith('__note') || key === 'call_notes' ? String(value) : words(value)}
          </span>
        ))}
      </div>
      <div className="mt-3 max-w-xl">
        <AlertsSummary alerts={data.alerts ?? []} />
      </div>
      <div className="mt-3 space-y-1.5">
        {data.turns.map((turn) => {
          const annotation = data.annotations.find((entry) => entry.turn_idx === turn.idx);
          const meta = annotation ? severityMeta(annotation.severity) : null;
          return (
            <div
              key={turn.idx}
              className="rounded-lg px-3 py-2 text-sm"
              style={{ background: turn.role === 'assistant' ? '#F6F8FB' : '#EEF4FA' }}
            >
              <span className="font-semibold" style={{ color: turn.role === 'assistant' ? '#D2553F' : '#4E7BA6' }}>
                {turn.role === 'assistant' ? 'Heather' : 'Tester'}:
              </span>{' '}
              <span style={{ color: 'var(--cc-ink)' }}>{turn.text}</span>
              {meta ? (
                <div className="mt-1">
                  <span className="rounded-full px-2 py-0.5 text-xs font-semibold" style={{ background: meta.fill, color: meta.color }}>
                    {meta.label}
                  </span>
                  {annotation?.text ? <span className="ml-2 text-xs italic" style={{ color: 'var(--cc-ink-soft)' }}>{annotation.text}</span> : null}
                </div>
              ) : null}
            </div>
          );
        })}
        {data.turns.length === 0 ? <p className="text-sm" style={{ color: 'var(--cc-ink-soft)' }}>Nothing was said on this call.</p> : null}
      </div>
    </div>
  );
}

export default function TesterResultsTab() {
  const [rows, setRows] = useState<AdminRow[]>([]);
  const [funnel, setFunnel] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [step, setStep] = useState<TesterCallStep>('teach_back');
  const [exporting, setExporting] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const result = await apiFetch<{ funnel: Record<string, number>; sessions: AdminRow[] }>('/api/tester/admin/sessions');
      setRows(result.sessions);
      setFunnel(result.funnel);
    } catch {
      setError('Tester results are not available. The tester workflow may be switched off.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const exportLabels = async () => {
    setExporting(true);
    try {
      const token = api.getToken();
      const response = await fetch(`${getPrimaryApiBaseUrl()}/api/tester/admin/export.jsonl`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!response.ok) throw new Error('export failed');
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = 'tester-labels.jsonl';
      link.click();
      URL.revokeObjectURL(url);
    } catch {
      setError('The export could not be downloaded.');
    } finally {
      setExporting(false);
    }
  };

  const average = useMemo(() => {
    const of = (callStep: TesterCallStep) => {
      const scores = rows.map((row) => finishedCall(row, callStep)?.overall).filter((score): score is number => typeof score === 'number');
      return scores.length > 0 ? (scores.reduce((sum, score) => sum + score, 0) / scores.length).toFixed(1) : null;
    };
    return { teach_back: of('teach_back'), follow_up: of('follow_up') };
  }, [rows]);

  const stats = [
    { label: 'Signed up', value: funnel.total ?? 0 },
    { label: 'Finished call 1', value: rows.filter((row) => finishedCall(row, 'teach_back')).length },
    { label: 'Finished call 2', value: rows.filter((row) => finishedCall(row, 'follow_up')).length },
    { label: 'Finished everything', value: funnel.done ?? 0 },
    { label: 'Average, call 1', value: average.teach_back ?? 'n/a' },
    { label: 'Average, call 2', value: average.follow_up ?? 'n/a' },
  ];

  return (
    <section className="cc-card mb-6 p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="cc-eyebrow mb-1">Public tester link</p>
          <h2 className="text-lg font-semibold" style={{ color: 'var(--cc-ink)' }}>
            Tester results
          </h2>
          <p className="mt-1 text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
            Everyone who opened the /try link. Open a row to read their answers and the lines they graded.
          </p>
        </div>
        <div className="flex gap-2">
          <button type="button" className="cc-btn" onClick={() => void load()} disabled={loading}>
            <RefreshCw size={15} /> Refresh
          </button>
          <button type="button" className="cc-btn cc-btn--sky" onClick={() => void exportLabels()} disabled={exporting || rows.length === 0}>
            <Download size={15} /> {exporting ? 'Exporting…' : 'Export labels'}
          </button>
        </div>
      </div>

      {error ? (
        <div className="cc-banner cc-banner--error mt-4" role="alert">
          {error}
        </div>
      ) : null}

      <div className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        {stats.map((stat) => (
          <div key={stat.label} className="rounded-xl px-3 py-2.5" style={{ background: '#F6F8FB' }}>
            <div className="text-xl font-semibold" style={{ color: '#4E7BA6' }}>
              {stat.value}
            </div>
            <div className="text-xs" style={{ color: 'var(--cc-ink-soft)' }}>
              {stat.label}
            </div>
          </div>
        ))}
      </div>

      <div className="mt-5 overflow-x-auto">
        <table className="w-full min-w-[720px] text-left text-sm">
          <thead>
            <tr style={{ color: 'var(--cc-ink-soft)' }}>
              <th className="w-8 py-2" />
              <th className="py-2 font-medium">Tester</th>
              <th className="py-2 font-medium">Role</th>
              <th className="py-2 font-medium">Where they are</th>
              <th className="py-2 font-medium">Call 1</th>
              <th className="py-2 font-medium">Call 2</th>
              <th className="py-2 font-medium">Lines graded</th>
              <th className="py-2 font-medium">Started</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const isOpen = open === row.id;
              const first = finishedCall(row, 'teach_back');
              const second = finishedCall(row, 'follow_up');
              const shown = finishedCall(row, step);
              const finals = Object.entries(row.finalFeedback);
              return (
                <Fragment key={row.id}>
                  <tr
                    className="cursor-pointer border-t"
                    style={{ borderColor: 'var(--cc-line, #E3E8EF)' }}
                    onClick={() => setOpen(isOpen ? null : row.id)}
                  >
                    <td className="py-2.5">{isOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}</td>
                    <td className="py-2.5 font-medium" style={{ color: 'var(--cc-ink)' }}>
                      {row.firstName} {row.lastName ?? ''}
                      <span className="ml-2 text-xs font-normal" style={{ color: 'var(--cc-ink-soft)' }}>
                        ···{row.phoneLast4}
                      </span>
                    </td>
                    <td className="py-2.5">
                      {ROLE_LABEL[row.role] ?? row.role}
                      {row.caseLabel ? (
                        <div className="text-xs" style={{ color: 'var(--cc-ink-soft)' }}>
                          {row.caseLabel}
                        </div>
                      ) : null}
                    </td>
                    <td className="py-2.5">{STAGE_LABEL[row.stage] ?? row.stage}</td>
                    <td className="py-2.5">{callCell(first)}</td>
                    <td className="py-2.5">{callCell(second)}</td>
                    <td className="py-2.5">{row.calls.reduce((sum, call) => sum + call.annotations, 0)}</td>
                    <td className="py-2.5">{new Date(row.createdAt).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</td>
                  </tr>
                  {isOpen ? (
                    <tr>
                      <td />
                      <td colSpan={7} className="pb-5 pt-1">
                        {finals.length > 0 ? (
                          <div className="mb-3 rounded-xl p-3" style={{ background: '#FBF4EC' }}>
                            <p className="cc-eyebrow mb-1">Closing answers</p>
                            {finals.map(([key, value]) => (
                              <p key={key} className="text-sm" style={{ color: 'var(--cc-ink)' }}>
                                <span className="font-semibold">{answerLabel(key)}:</span> {key.endsWith('__note') || key === 'call_notes' ? String(value) : words(value)}
                              </p>
                            ))}
                          </div>
                        ) : null}
                        <div className="mb-3 flex gap-2">
                          {(['teach_back', 'follow_up'] as const).map((callStep) => (
                            <button
                              key={callStep}
                              type="button"
                              className={`cc-btn ${step === callStep ? 'cc-btn--primary' : ''}`}
                              onClick={(event) => {
                                event.stopPropagation();
                                setStep(callStep);
                              }}
                            >
                              {STEP_LABEL[callStep]}
                            </button>
                          ))}
                        </div>
                        {shown ? <CallDetail key={shown.id} call={shown} /> : <p className="text-sm" style={{ color: 'var(--cc-ink-soft)' }}>No finished call here yet.</p>}
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
              );
            })}
            {!loading && rows.length === 0 ? (
              <tr>
                <td colSpan={8} className="py-6 text-center" style={{ color: 'var(--cc-ink-soft)' }}>
                  Nobody has opened the tester link yet.
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
    </section>
  );
}
