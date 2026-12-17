import { useEffect, useMemo, useRef, useState } from 'react';
import {
  BellPlus,
  CheckCircle2,
  FileText,
  PhoneForwarded,
  RefreshCcw,
  ShieldAlert,
  XCircle,
} from 'lucide-react';
import {
  api,
  type ConversationAuditDetail,
  type ConversationAuditDismissReason,
  type ConversationAuditFinding,
  type ConversationAuditRunStatus,
  type ConversationAuditRunSummary,
} from '../../api';
import CopyTranscriptButton from '../CopyTranscriptButton';
import { Spinner } from '../command-center/primitives';

const dismissReasons: Array<{ value: ConversationAuditDismissReason; label: string }> = [
  { value: 'incorrect_evidence', label: 'Incorrect evidence' },
  { value: 'patient_baseline_explains_it', label: 'Baseline explains it' },
  { value: 'already_handled', label: 'Already handled' },
  { value: 'not_clinically_significant', label: 'Not significant' },
  { value: 'duplicate', label: 'Duplicate' },
  { value: 'policy_mismatch', label: 'Policy mismatch' },
  { value: 'other', label: 'Other' },
];

const zoneStyles = {
  red: 'bg-[#FBE7E0] text-[#8c3829] border-[#F1B2A4]',
  yellow: 'bg-[#F8EADB] text-[#774f2f] border-[#E6C79A]',
  none: 'bg-[#E5F0EA] text-[#345c4c] border-[#BFD8CB]',
  unclear: 'bg-[#E6F1FB] text-[#33526f] border-[#C9DDEF]',
} as const;

const statusStyles = {
  open: 'bg-[#FBE7E0] text-[#8c3829]',
  valid: 'bg-[#E5F0EA] text-[#345c4c]',
  dismissed: 'bg-[#f3f4f6] text-[#4b5563]',
  converted_to_escalation: 'bg-[#E6F1FB] text-[#33526f]',
  follow_up_created: 'bg-[#F8EADB] text-[#774f2f]',
} as const;

function patientName(run: { patient: ConversationAuditRunSummary['patient'] }): string {
  if (!run.patient) return 'Unknown patient';
  return [run.patient.firstName, run.patient.lastName].filter(Boolean).join(' ').trim() || run.patient.phone;
}

function formatTime(value?: string | null): string {
  if (!value) return 'Not recorded';
  return new Date(value).toLocaleString();
}

function evidenceText(value: any): string {
  if (!value) return '';
  if (typeof value === 'string') return value;
  return String(value.quote || value.text || value.content || value.summary || JSON.stringify(value));
}

function citationText(value: any): string {
  if (!value) return '';
  if (typeof value === 'string') return value;
  return String(value.citation || value.text || value.section || JSON.stringify(value));
}

function evidenceTarget(value: any): { messageIndex?: number; quote?: string } {
  if (!value || typeof value !== 'object') {
    return { quote: typeof value === 'string' ? value : undefined };
  }
  const record = value as Record<string, unknown>;
  const rawIndex = record.messageIndex ?? record.index ?? record.turnIndex;
  const parsedIndex =
    typeof rawIndex === 'number'
      ? rawIndex
      : typeof rawIndex === 'string'
        ? Number.parseInt(rawIndex, 10)
        : undefined;
  const quote =
    typeof record.quote === 'string'
      ? record.quote
      : typeof record.text === 'string'
        ? record.text
        : typeof record.content === 'string'
          ? record.content
          : undefined;

  return {
    messageIndex: Number.isFinite(parsedIndex) ? parsedIndex : undefined,
    quote,
  };
}

function findMessageIndexByQuote(
  messages: Array<{ content?: string }>,
  quote?: string
): number | undefined {
  const needle = quote?.trim();
  if (!needle) return undefined;
  const normalizedNeedle = needle.toLowerCase();
  const exact = messages.findIndex((message) =>
    String(message.content || '').toLowerCase().includes(normalizedNeedle)
  );
  if (exact >= 0) return exact;

  const compactNeedle = normalizedNeedle.replace(/\s+/g, ' ');
  const fuzzy = messages.findIndex((message) =>
    String(message.content || '').toLowerCase().replace(/\s+/g, ' ').includes(compactNeedle)
  );
  return fuzzy >= 0 ? fuzzy : undefined;
}

function renderHighlightedContent(content: string, quote?: string) {
  const trimmedQuote = quote?.trim();
  if (!trimmedQuote) {
    return content;
  }

  const lowerContent = content.toLowerCase();
  const lowerQuote = trimmedQuote.toLowerCase();
  const start = lowerContent.indexOf(lowerQuote);
  if (start < 0) {
    return content;
  }

  const end = start + trimmedQuote.length;
  return (
    <>
      {content.slice(0, start)}
      <mark className="rounded bg-[#F8EADB] px-1 text-[#7A4D25]">{content.slice(start, end)}</mark>
      {content.slice(end)}
    </>
  );
}

function sortFindings(findings: ConversationAuditFinding[]): ConversationAuditFinding[] {
  return [...findings].sort((a, b) => {
    const priority = (finding: ConversationAuditFinding) =>
      (finding.highPriority ? 100 : 0) +
      (finding.zone === 'red' ? 30 : finding.zone === 'yellow' ? 20 : 0) +
      (finding.reviewStatus === 'open' ? 10 : 0);
    return priority(b) - priority(a);
  });
}

export default function SafetyAuditsTab() {
  const [runs, setRuns] = useState<ConversationAuditRunSummary[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ConversationAuditDetail | null>(null);
  const [statusFilter, setStatusFilter] = useState<ConversationAuditRunStatus | ''>('');
  const [loadingRuns, setLoadingRuns] = useState(true);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [actingFindingId, setActingFindingId] = useState<string | null>(null);
  const [dismissReasonByFinding, setDismissReasonByFinding] = useState<Record<string, ConversationAuditDismissReason>>({});
  const [noteByFinding, setNoteByFinding] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [activeCitation, setActiveCitation] = useState<{ messageIndex: number; quote?: string } | null>(null);
  const transcriptMessageRefs = useRef<Record<number, HTMLDivElement | null>>({});

  async function refreshRuns(nextStatus = statusFilter) {
    try {
      setLoadingRuns(true);
      setError(null);
      const response = await api.getConversationSafetyAudits({ limit: 80, offset: 0, status: nextStatus });
      const sorted = [...response.runs].sort((a, b) => {
        const score = (run: ConversationAuditRunSummary) =>
          run.findingCounts.open * 50 + run.findingCounts.highPriority * 30 + run.findingCounts.red * 20;
        return score(b) - score(a) || new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
      });
      setRuns(sorted);
      if (!selectedRunId && sorted.length > 0) {
        setSelectedRunId(sorted[0].id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load safety audits');
    } finally {
      setLoadingRuns(false);
    }
  }

  async function loadDetail(runId: string) {
    try {
      setLoadingDetail(true);
      setError(null);
      setDetail(await api.getConversationSafetyAudit(runId));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load safety audit');
    } finally {
      setLoadingDetail(false);
    }
  }

  useEffect(() => {
    void refreshRuns();
  }, []);

  useEffect(() => {
    if (!selectedRunId) {
      setDetail(null);
      return;
    }
    void loadDetail(selectedRunId);
  }, [selectedRunId]);

  async function reviewFinding(
    finding: ConversationAuditFinding,
    payload:
      | { action: 'mark_valid'; note?: string }
      | { action: 'dismiss'; reason: ConversationAuditDismissReason; note?: string }
      | { action: 'convert_to_escalation'; note?: string }
      | { action: 'create_follow_up'; note?: string }
  ) {
    try {
      setActingFindingId(finding.id);
      const response = await api.updateConversationSafetyAuditFinding(finding.id, payload);
      setDetail((current) =>
        current
          ? {
              ...current,
              findings: current.findings.map((item) =>
                item.id === response.finding.id ? response.finding : item
              ),
            }
          : current
      );
      await refreshRuns();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update finding');
    } finally {
      setActingFindingId(null);
    }
  }

  const selectedRun = useMemo(
    () => runs.find((run) => run.id === selectedRunId) || null,
    [runs, selectedRunId]
  );

  function jumpToEvidence(item: any) {
    const messages = detail?.transcript?.messages || [];
    const target = evidenceTarget(item);
    const messageIndex =
      target.messageIndex !== undefined && target.messageIndex >= 0 && target.messageIndex < messages.length
        ? target.messageIndex
        : findMessageIndexByQuote(messages, target.quote);

    if (messageIndex === undefined) {
      return;
    }

    setActiveCitation({ messageIndex, quote: target.quote });
    window.requestAnimationFrame(() => {
      transcriptMessageRefs.current[messageIndex]?.scrollIntoView({
        behavior: 'smooth',
        block: 'center',
      });
    });
  }

  return (
    <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-[320px_minmax(0,1fr)]">
      <div className="cc-card overflow-hidden">
        <div className="border-b border-[var(--cc-line)] p-5">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <h2 className="cc-display text-[17px] font-semibold text-[var(--cc-slate)]">Safety Audits</h2>
              <p className="mt-0.5 text-[13px] text-[var(--cc-ink-soft)]">Post-conversation findings for dev/admin review.</p>
            </div>
            <button
              type="button"
              onClick={() => void refreshRuns()}
              className="cc-btn shrink-0"
              style={{ padding: 10 }}
              title="Refresh audits"
              aria-label="Refresh audits"
            >
              <RefreshCcw className="h-4 w-4" />
            </button>
          </div>
          <select
            value={statusFilter}
            onChange={(event) => {
              const next = event.target.value as ConversationAuditRunStatus | '';
              setStatusFilter(next);
              void refreshRuns(next);
            }}
            aria-label="Filter audits by status"
            className="mt-4 w-full rounded-xl border border-[var(--cc-line-strong)] bg-white px-3 py-2.5 text-sm text-[var(--cc-ink)]"
          >
            <option value="">All statuses</option>
            <option value="queued">Queued</option>
            <option value="running">Running</option>
            <option value="completed">Completed</option>
            <option value="failed">Failed</option>
          </select>
        </div>

        <div className="cc-scroll max-h-[820px] overflow-y-auto">
          {loadingRuns ? (
            <div className="p-8" aria-label="Loading audits"><Spinner /></div>
          ) : runs.length === 0 ? (
            <div className="cc-empty">
              <ShieldAlert size={24} style={{ color: 'var(--cc-ink-faint)' }} />
              <strong>No audits found.</strong>
            </div>
          ) : (
            runs.map((run) => {
              const active = run.id === selectedRunId;
              return (
                <button
                  key={run.id}
                  type="button"
                  onClick={() => setSelectedRunId(run.id)}
                  className={`block w-full border-b border-[var(--cc-line)] px-5 py-4 text-left transition-colors ${
                    active ? 'bg-[var(--cc-sky-bg)]' : 'hover:bg-[rgba(230,241,251,0.55)]'
                  }`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="truncate font-semibold text-[var(--cc-slate)]">{patientName(run)}</div>
                      <div className="mt-1 text-[13px] text-[var(--cc-ink-soft)]">
                        {run.channel || 'unknown'} · {formatTime(run.createdAt)}
                      </div>
                    </div>
                    <span className="shrink-0 rounded-full bg-[#f3f4f6] px-2.5 py-1 text-xs font-semibold text-[#4b5563]">
                      {run.status}
                    </span>
                  </div>
                  <div className="mt-3 flex flex-wrap gap-2 text-xs">
                    <span className="cc-mono rounded-full bg-[#FBE7E0] px-2.5 py-1 font-semibold text-[#8c3829]">
                      {run.findingCounts.red} red
                    </span>
                    <span className="cc-mono rounded-full bg-[#F8EADB] px-2.5 py-1 font-semibold text-[#774f2f]">
                      {run.findingCounts.yellow} yellow
                    </span>
                    <span className="cc-mono rounded-full bg-[#f3f4f6] px-2.5 py-1 font-semibold text-[#4b5563]">
                      {run.findingCounts.open} open
                    </span>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </div>

      <div className="min-w-0 space-y-4">
        {error && (
          <div className="cc-banner cc-banner--error" role="alert">
            <span className="min-w-0 break-words">{error}</span>
          </div>
        )}

        {!selectedRun ? (
          <div className="cc-card cc-empty">
            <ShieldAlert size={24} style={{ color: 'var(--cc-ink-faint)' }} />
            <strong>Select an audit to review.</strong>
          </div>
        ) : loadingDetail || !detail ? (
          <div className="cc-card p-8" aria-label="Loading audit detail"><Spinner /></div>
        ) : (
          <>
            <div className="cc-card p-5">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <ShieldAlert className="h-5 w-5 shrink-0 text-[#D2553F]" />
                    <h2 className="cc-display truncate text-lg font-semibold text-[var(--cc-slate)]">{patientName(selectedRun)}</h2>
                  </div>
                  <p className="mt-1 text-sm text-[var(--cc-ink-soft)]">
                    {detail.run.channel || 'unknown'} audit · {detail.findings.length} finding(s) · policy {detail.run.policySource}
                  </p>
                </div>
                <div className="cc-mono text-right text-[13px] text-[var(--cc-ink-soft)]">
                  <div>Eligible {formatTime(detail.run.eligibleAt)}</div>
                  <div>Completed {formatTime(detail.run.completedAt)}</div>
                </div>
              </div>
            </div>

            <div className="space-y-3">
              {sortFindings(detail.findings).map((finding) => {
                const reason = dismissReasonByFinding[finding.id] || 'incorrect_evidence';
                const note = noteByFinding[finding.id] || '';
                const disabled = actingFindingId === finding.id || finding.reviewStatus !== 'open';
                return (
                  <div
                    key={finding.id}
                    className={`cc-card p-5 ${finding.highPriority && finding.zone === 'red' ? 'ring-2 ring-[#D2553F]/70' : ''}`}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className={`rounded-full border px-2.5 py-1 text-xs font-semibold tracking-wide ${zoneStyles[finding.zone]}`}>
                            {finding.zone.toUpperCase()}
                          </span>
                          <span className="rounded-full bg-[#f3f4f6] px-2.5 py-1 text-xs font-semibold text-[#4b5563]">
                            {finding.findingType.replace(/_/g, ' ')}
                          </span>
                          <span className={`rounded-full px-2.5 py-1 text-xs font-semibold ${statusStyles[finding.reviewStatus]}`}>
                            {finding.reviewStatus.replace(/_/g, ' ')}
                          </span>
                          {finding.highPriority && (
                            <span className="rounded-full bg-[#D2553F] px-2.5 py-1 text-xs font-semibold text-white">
                              high priority
                            </span>
                          )}
                        </div>
                        <h3 className="mt-3 break-words text-base font-semibold text-[var(--cc-slate)]">{finding.summary}</h3>
                        {finding.recommendedAction && (
                          <p className="mt-2 text-sm text-[var(--cc-ink-soft)]">{finding.recommendedAction}</p>
                        )}
                      </div>
                      <div className="cc-mono shrink-0 text-sm font-semibold text-[var(--cc-ink-soft)]" title="Model confidence">
                        {Math.round(Number(finding.confidence) * 100)}%
                      </div>
                    </div>

                    <div className="mt-4 grid gap-3 lg:grid-cols-2">
                      <div className="rounded-xl border border-[var(--cc-line)] bg-[#f8fafc] p-4">
                        <div className="mb-2 flex items-center gap-2 text-sm font-semibold text-[var(--cc-slate)]">
                          <FileText className="h-4 w-4" />
                          Evidence
                        </div>
                        <ul className="space-y-2 text-sm text-[var(--cc-ink-soft)]">
                          {(finding.transcriptEvidence || []).slice(0, 4).map((item, index) => (
                            <li key={index}>
                              <button
                                type="button"
                                onClick={() => jumpToEvidence(item)}
                                className="w-full break-words rounded-lg border border-transparent px-2 py-1.5 text-left transition-colors hover:border-[#C9DDEF] hover:bg-[#E6F1FB] hover:text-[#33526f]"
                              >
                                {evidenceText(item)}
                              </button>
                            </li>
                          ))}
                        </ul>
                      </div>
                      <div className="rounded-xl border border-[var(--cc-line)] bg-[#f8fafc] p-4">
                        <div className="mb-2 text-sm font-semibold text-[var(--cc-slate)]">Daniels citations</div>
                        <ul className="space-y-2 text-sm text-[var(--cc-ink-soft)]">
                          {(finding.policyCitations || []).slice(0, 4).map((item, index) => (
                            <li key={index}>{citationText(item)}</li>
                          ))}
                        </ul>
                      </div>
                    </div>

                    {finding.reviewStatus === 'open' && (
                      <div className="mt-4 flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          disabled={disabled}
                          onClick={() => reviewFinding(finding, { action: 'mark_valid', note })}
                          className="cc-btn cc-btn--primary"
                        >
                          <CheckCircle2 className="h-4 w-4" />
                          Mark valid
                        </button>
                        <button
                          type="button"
                          disabled={disabled}
                          onClick={() => reviewFinding(finding, { action: 'convert_to_escalation', note })}
                          className="cc-btn"
                        >
                          <BellPlus className="h-4 w-4" />
                          Convert
                        </button>
                        <button
                          type="button"
                          disabled={disabled}
                          onClick={() => reviewFinding(finding, { action: 'create_follow_up', note })}
                          className="cc-btn"
                        >
                          <PhoneForwarded className="h-4 w-4" />
                          Follow-up
                        </button>
                        <select
                          value={reason}
                          onChange={(event) =>
                            setDismissReasonByFinding((current) => ({
                              ...current,
                              [finding.id]: event.target.value as ConversationAuditDismissReason,
                            }))
                          }
                          aria-label="Dismiss reason"
                          className="rounded-xl border border-[var(--cc-line-strong)] bg-white px-3 py-2.5 text-sm text-[var(--cc-ink)]"
                        >
                          {dismissReasons.map((item) => (
                            <option key={item.value} value={item.value}>{item.label}</option>
                          ))}
                        </select>
                        <button
                          type="button"
                          disabled={disabled}
                          onClick={() => reviewFinding(finding, { action: 'dismiss', reason, note })}
                          className="cc-btn"
                        >
                          <XCircle className="h-4 w-4" />
                          Dismiss
                        </button>
                      </div>
                    )}

                    <textarea
                      value={note}
                      onChange={(event) =>
                        setNoteByFinding((current) => ({ ...current, [finding.id]: event.target.value }))
                      }
                      placeholder="Optional reviewer note"
                      aria-label="Reviewer note"
                      className="mt-4 min-h-[72px] w-full rounded-xl border border-[var(--cc-line-strong)] bg-white px-3 py-2.5 text-sm text-[var(--cc-ink)]"
                    />
                  </div>
                );
              })}
            </div>

            <div className="grid items-start gap-4 lg:grid-cols-2">
              <div className="cc-card p-5">
                <h3 className="cc-display text-base font-semibold text-[var(--cc-slate)]">Triage Decisions</h3>
                <div className="mt-3 space-y-3">
                  {detail.triageDecisions.length === 0 ? (
                    <p className="text-sm text-[var(--cc-ink-soft)]">No triage decisions logged.</p>
                  ) : (
                    detail.triageDecisions.map((decision) => (
                      <div key={decision.id} className="rounded-xl border border-[var(--cc-line)] bg-white p-3 text-sm">
                        <div className="font-semibold text-[var(--cc-slate)]">{decision.status}</div>
                        <div className="text-[var(--cc-ink-soft)]">{decision.reasonForHeather || 'No reason recorded'}</div>
                      </div>
                    ))
                  )}
                </div>
              </div>

              <div className="cc-card p-5">
                <div className="flex items-center justify-between gap-3">
                  <h3 className="cc-display text-base font-semibold text-[var(--cc-slate)]">Transcript</h3>
                  <CopyTranscriptButton
                    messages={detail.transcript?.messages}
                    label="Copy transcript"
                    labels={{ assistant: 'Assistant' }}
                  />
                </div>
                <p className="mt-1 text-sm text-[var(--cc-ink-soft)]">
                  Evidence rows above jump to the cited message and highlight the quoted span when available.
                </p>
                <div className="cc-scroll mt-3 max-h-[34rem] space-y-3 overflow-y-auto rounded-xl border border-[var(--cc-line)] bg-[#f8fafc] p-3">
                  {(detail.transcript?.messages || []).map((message, index) => {
                    const active = activeCitation?.messageIndex === index;
                    return (
                    <div
                      key={index}
                      ref={(element) => {
                        transcriptMessageRefs.current[index] = element;
                      }}
                      className={`rounded-lg border bg-white p-3 text-sm transition ${
                        active ? 'border-[#4E7BA6] ring-2 ring-[#C9DDEF]' : 'border-[var(--cc-line)]'
                      }`}
                    >
                      <div className="mb-1 flex items-center justify-between gap-3 font-semibold text-[var(--cc-slate)]">
                        <span>{message.role}</span>
                        <span className="cc-mono text-xs font-medium text-[var(--cc-ink-soft)]">#{index}</span>
                      </div>
                      <div className="whitespace-pre-wrap break-words leading-relaxed text-[var(--cc-ink)]">
                        {renderHighlightedContent(
                          message.content,
                          active ? activeCitation?.quote : undefined
                        )}
                      </div>
                    </div>
                    );
                  })}
                </div>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
