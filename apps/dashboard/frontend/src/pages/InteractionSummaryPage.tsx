import { useEffect, useState } from 'react';
import { AlertCircle, ArrowLeft, Check, Circle, FileQuestion } from 'lucide-react';
import { api, type InteractionSummary, type ActionTask, type EscalationEvent, type AskInteractionResponse } from '../api';
import { PageHeader, PageShell, Spinner } from '../components/command-center/primitives';
import '../lib/command-center/tokens.css';

// ─── Status pill tones (brand status colours: Coral-deep / Sand / Sage) ──────

const TONE = {
  high: { background: '#FBE7E0', color: '#B5442F' },
  watch: { background: '#F8EADB', color: '#8A5A2C' },
  stable: { background: '#E5F0EA', color: '#3D7560' },
  neutral: { background: '#EEF1F4', color: '#4B5563' },
} as const;

const pillClass = 'inline-flex flex-shrink-0 items-center rounded-full px-2.5 py-1 text-xs font-semibold';

const severityTone: Record<string, (typeof TONE)[keyof typeof TONE]> = {
  green: TONE.stable,
  yellow: TONE.watch,
  red: TONE.high,
};

const escalationStatusTone: Record<string, (typeof TONE)[keyof typeof TONE]> = {
  sent: TONE.stable,
  failed: TONE.high,
  pending: TONE.watch,
  blocked_missing_contact: TONE.neutral,
};

const cardTitleClass = 'text-[17px] font-semibold leading-snug text-[var(--cc-slate)]';
const rowClass = 'flex min-h-[48px] items-center gap-3 border-t border-[var(--cc-line)] py-2.5 first:border-t-0';

const actionTypeLabels: Record<string, string> = {
  reschedule: 'Call for Rescheduling',
  assign_protocol: 'Assign a New Protocol',
  call_pcp: 'Call PCP',
  call_labs: 'Call Labs',
  follow_up_call: 'Follow-Up Call',
};

// ─── Helper to get checklistId from URL ─────────────────────────────────────

function getChecklistIdFromPath(): string | null {
  const match = window.location.pathname.match(/\/interaction\/([^/]+)\/summary/);
  return match ? match[1] : null;
}

// ─── Main Component ─────────────────────────────────────────────────────────

export default function InteractionSummaryPage() {
  const checklistId = getChecklistIdFromPath();

  const [summary, setSummary] = useState<InteractionSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Q&A state
  const [question, setQuestion] = useState('');
  const [asking, setAsking] = useState(false);
  const [qaHistory, setQaHistory] = useState<AskInteractionResponse[]>([]);

  // Action state
  const [creatingAction, setCreatingAction] = useState<string | null>(null);

  useEffect(() => {
    if (checklistId) loadSummary(checklistId);
  }, [checklistId]);

  const loadSummary = async (id: string) => {
    try {
      setLoading(true);
      setError(null);
      const data = await api.getInteractionSummary(id);
      setSummary(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load summary');
    } finally {
      setLoading(false);
    }
  };

  const handleAsk = async () => {
    if (!checklistId || !question.trim()) return;
    try {
      setAsking(true);
      const response = await api.askAboutInteraction(checklistId, question.trim());
      setQaHistory(prev => [...prev, response]);
      setQuestion('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to get answer');
    } finally {
      setAsking(false);
    }
  };

  const handleCreateAction = async (type: string) => {
    if (!checklistId) return;
    try {
      setCreatingAction(type);
      const action = await api.createInteractionAction(checklistId, {
        type,
        description: actionTypeLabels[type] || type,
      });
      // Refresh summary to show new action
      setSummary(prev => prev ? {
        ...prev,
        actions: [...prev.actions, action],
      } : prev);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create action');
    } finally {
      setCreatingAction(null);
    }
  };

  // ─── Loading / Error states ───────────────────────────────────────────────

  if (!checklistId) {
    return (
      <PageShell narrow>
        <div className="cc-card cc-empty">
          <FileQuestion size={28} aria-hidden="true" />
          <strong>Invalid URL</strong>
          No checklist ID found.
        </div>
      </PageShell>
    );
  }

  if (loading) {
    return (
      <PageShell narrow>
        <div role="status" aria-label="Loading interaction summary">
          <Spinner />
        </div>
      </PageShell>
    );
  }

  if (error) {
    return (
      <PageShell narrow>
        <div className="cc-banner cc-banner--error" role="alert">
          <AlertCircle size={18} className="mt-0.5 flex-shrink-0" aria-hidden="true" />
          <span className="min-w-0 break-words">{error}</span>
        </div>
      </PageShell>
    );
  }

  if (!summary) return null;

  const { checklist, patient, transcript, protocolInfo, escalationEvents, actions } = summary;
  const patientName = [patient?.firstName, patient?.lastName].filter(Boolean).join(' ') || 'Unknown Patient';

  // ─── Render ───────────────────────────────────────────────────────────────

  return (
    <PageShell narrow>
      {/* Back button */}
      <button
        onClick={() => window.history.back()}
        className="mb-5 inline-flex items-center gap-1.5 text-sm font-medium text-[var(--cc-sky-deep)] hover:underline"
      >
        <ArrowLeft size={16} aria-hidden="true" />
        Back
      </button>

      {/* ── Header ─────────────────────────────────────────────────────────── */}
      <PageHeader
        eyebrow="Care Team · Interaction"
        title="Interaction Summary"
        sub={
          <>
            <span className="font-medium text-[var(--cc-slate)]">{patientName}</span>{' '}
            {patient?.phone ? `(${patient.phone})` : ''}
            {protocolInfo && (
              <span className="mt-0.5 block">
                Protocol: <span className="font-medium text-[var(--cc-slate)]">{protocolInfo.protocolName}</span>
                <span className="mx-1.5">&middot;</span>
                {new Date(protocolInfo.assignedAt).toLocaleDateString()}
              </span>
            )}
          </>
        }
        actions={
          (checklist.severity || checklist.outcome) ? (
            <>
              {checklist.severity && (
                <span className={pillClass} style={severityTone[checklist.severity] || TONE.neutral}>
                  {checklist.severity.toUpperCase()}
                </span>
              )}
              {checklist.outcome && (
                <span className={`${pillClass} border border-[var(--cc-line-strong)] bg-white capitalize text-[var(--cc-slate)]`}>
                  {checklist.outcome}
                </span>
              )}
            </>
          ) : undefined
        }
      />

      <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)]">
        {/* ═══ Main column — what happened on the call ═══ */}
        <div className="min-w-0 space-y-6">
          {/* Scores row */}
          {checklist.overallScore && (
            <div className="cc-card grid grid-cols-2 sm:grid-cols-4">
              {[
                { label: 'Overall', value: checklist.overallScore },
                { label: 'Coverage', value: checklist.coverageScore },
                { label: 'Safety', value: checklist.safetyScore },
                { label: 'Engagement', value: checklist.engagementScore },
              ].map(score => score.value ? (
                <div key={score.label} className="border-l border-[var(--cc-line)] px-6 py-5 first:border-l-0">
                  <div className="cc-eyebrow">{score.label}</div>
                  <div className="mt-1.5 text-[26px] font-semibold leading-none tabular-nums text-[var(--cc-slate)]">
                    {parseFloat(score.value).toFixed(0)}%
                  </div>
                </div>
              ) : null)}
            </div>
          )}

          {/* ── Care Management Note ─────────────────────────────────────────── */}
          {checklist.careManagementNote && (
            <div className="cc-card p-6">
              <h2 className={`${cardTitleClass} mb-3`}>Care Management Note</h2>
              <div className="max-w-[72ch] whitespace-pre-wrap break-words text-[15px] leading-relaxed text-[var(--cc-slate)]">
                {checklist.careManagementNote}
              </div>
            </div>
          )}

          {/* ── Structured Checklist Responses ────────────────────────────────── */}
          <div className="cc-card p-6">
            <h2 className={`${cardTitleClass} mb-2`}>
              Checklist Items
              {checklist.completionRate && (
                <span className="ml-2 text-sm font-normal text-[var(--cc-ink-soft)]">
                  ({parseFloat(checklist.completionRate).toFixed(0)}% complete)
                </span>
              )}
            </h2>
            <div>
              {(checklist.expectedItems || []).map((item) => {
                const completed = (checklist.completedItems || []).find(c => c.key === item.key);
                return (
                  <div key={item.key} className={rowClass}>
                    <div
                      className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-full"
                      style={completed ? TONE.stable : TONE.neutral}
                      title={completed ? 'Completed' : 'Not completed'}
                    >
                      {completed
                        ? <Check size={14} strokeWidth={3} aria-hidden="true" />
                        : <Circle size={10} strokeWidth={2.5} aria-hidden="true" />}
                    </div>
                    <div className="min-w-0 flex-1">
                      <span className={`text-[15px] ${completed ? 'text-[var(--cc-slate)]' : 'text-[var(--cc-ink-soft)]'}`}>{item.label}</span>
                      {item.required && <span className="ml-1 text-sm font-semibold text-[#D2553F]" title="Required">*</span>}
                    </div>
                    {completed?.value !== undefined && completed?.value !== null && (
                      <span className="max-w-[45%] break-words rounded-lg border border-[var(--cc-line)] bg-[#FAFBFC] px-2.5 py-1 text-right text-[13px] font-medium text-[var(--cc-ink-soft)]">
                        {String(completed.value)}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* ── Transcript ───────────────────────────────────────────────────── */}
          {transcript && transcript.messages.length > 0 && (
            <div className="cc-card p-6">
              <h2 className={`${cardTitleClass} mb-3`}>Call Transcript</h2>
              <div className="cc-scroll max-h-[480px] space-y-2 overflow-y-auto pr-1">
                {transcript.messages.map((msg, i) => (
                  <div
                    key={i}
                    className={`rounded-xl px-4 py-2.5 text-[15px] leading-relaxed text-[var(--cc-slate)] ${
                      msg.role === 'assistant' ? 'bg-[var(--cc-sky-bg)]' : 'bg-[#F4F6F8]'
                    }`}
                  >
                    <span className="mr-2 text-xs font-semibold uppercase tracking-wide text-[var(--cc-ink-soft)]">
                      {msg.role === 'assistant' ? 'AI' : msg.role === 'user' ? 'Patient' : msg.role || '?'}
                    </span>
                    {msg.content || '(empty)'}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* ═══ Side column — what to do about it ═══ */}
        <div className="min-w-0 space-y-6">
          {/* ── Action Buttons ───────────────────────────────────────────────── */}
          <div className="cc-card p-6">
            <h2 className={`${cardTitleClass} mb-3`}>Actions</h2>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-1">
              {(['reschedule', 'assign_protocol', 'call_pcp', 'call_labs'] as const).map(type => {
                const alreadyCreated = actions.some(a => a.itemType === type);
                return (
                  <button
                    key={type}
                    onClick={() => handleCreateAction(type)}
                    disabled={creatingAction === type || alreadyCreated}
                    className={
                      alreadyCreated
                        ? 'flex min-h-[44px] w-full cursor-default items-center justify-center gap-2 rounded-xl border border-[#cbe1d5] bg-[#E5F0EA] px-4 text-sm font-semibold text-[#3D7560]'
                        : 'cc-btn min-h-[44px] w-full !whitespace-normal'
                    }
                  >
                    {alreadyCreated ? (
                      <>
                        <Check size={16} strokeWidth={2.5} aria-hidden="true" />
                        {actionTypeLabels[type]} (Created)
                      </>
                    ) : creatingAction === type ? (
                      'Creating...'
                    ) : (
                      actionTypeLabels[type]
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          {/* ── Q&A Section ──────────────────────────────────────────────────── */}
          <div className="cc-card p-6">
            <h2 className={cardTitleClass}>Ask a Question</h2>
            <p className="mb-4 mt-1 text-sm text-[var(--cc-ink-soft)]">
              Ask about the call transcript, symptoms discussed, or checklist findings.
            </p>

            {/* Previous Q&A */}
            {qaHistory.length > 0 && (
              <div className="mb-4 space-y-4">
                {qaHistory.map((qa, i) => (
                  <div key={i} className="space-y-1.5">
                    <div className="break-words text-sm font-semibold text-[var(--cc-slate)]">Q: {qa.question}</div>
                    <div className="whitespace-pre-wrap break-words rounded-xl bg-[var(--cc-sky-bg)] p-3 text-sm leading-relaxed text-[var(--cc-slate)]">
                      {qa.answer}
                    </div>
                  </div>
                ))}
              </div>
            )}

            <div className="flex flex-wrap gap-2">
              <input
                type="text"
                value={question}
                onChange={e => setQuestion(e.target.value)}
                onKeyDown={e => e.key === 'Enter' && handleAsk()}
                placeholder="e.g., Did the patient report any chest pain?"
                aria-label="Question about this interaction"
                className="min-h-[44px] min-w-0 flex-1 basis-[200px] rounded-xl border border-[var(--cc-line-strong)] bg-white px-3.5 text-[15px] text-[var(--cc-slate)] placeholder:text-[#8a929c] focus:border-[var(--cc-sky-deep)] focus:outline-none focus:ring-2 focus:ring-[var(--cc-sky)]"
                disabled={asking}
              />
              <button
                onClick={handleAsk}
                disabled={asking || !question.trim()}
                className="cc-btn cc-btn--primary min-h-[44px] !px-5"
              >
                {asking ? 'Asking...' : 'Ask'}
              </button>
            </div>
          </div>

          {/* ── Escalation Events ────────────────────────────────────────────── */}
          {escalationEvents.length > 0 && (
            <div className="cc-card p-6">
              <h2 className={`${cardTitleClass} mb-2`}>
                Escalation SMS Events
                <span className="ml-2 text-sm font-normal text-[var(--cc-ink-soft)]">({escalationEvents.length})</span>
              </h2>
              <div>
                {escalationEvents.map((event: EscalationEvent) => (
                  <div key={event.id} className={`${rowClass} justify-between`}>
                    <div className="min-w-0">
                      <div className="break-words text-[15px]">
                        <span className="font-medium capitalize text-[var(--cc-slate)]">
                          {event.recipientType.replace(/_/g, ' ')}
                        </span>
                        {event.recipientName && (
                          <span className="ml-1 text-[var(--cc-ink-soft)]">
                            ({event.recipientName})
                          </span>
                        )}
                      </div>
                      {event.recipientContact && (
                        <div className="text-[13px] tabular-nums text-[var(--cc-ink-soft)]">{event.recipientContact}</div>
                      )}
                    </div>
                    <span className={`${pillClass} capitalize`} style={escalationStatusTone[event.status] || TONE.neutral}>
                      {event.status.replace(/_/g, ' ')}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* ── Action Log ───────────────────────────────────────────────────── */}
          {actions.length > 0 && (
            <div className="cc-card p-6">
              <h2 className={`${cardTitleClass} mb-2`}>
                Action Log
                <span className="ml-2 text-sm font-normal text-[var(--cc-ink-soft)]">({actions.length})</span>
              </h2>
              <div>
                {actions.map((action: ActionTask) => (
                  <div key={action.id} className={`${rowClass} justify-between`}>
                    <div className="min-w-0">
                      <div className="break-words text-[15px] font-medium text-[var(--cc-slate)]">
                        {actionTypeLabels[action.itemType] || action.itemType}
                      </div>
                      <div className="text-[13px] tabular-nums text-[var(--cc-ink-soft)]">
                        {new Date(action.createdAt).toLocaleString()}
                      </div>
                    </div>
                    <span
                      className={`${pillClass} capitalize`}
                      style={
                        action.status === 'completed'
                          ? TONE.stable
                          : action.status === 'overdue'
                          ? TONE.high
                          : TONE.watch
                      }
                    >
                      {action.status}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </PageShell>
  );
}
