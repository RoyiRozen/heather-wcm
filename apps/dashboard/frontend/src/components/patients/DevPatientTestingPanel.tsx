import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CalendarDays,
  CheckCircle2,
  LoaderCircle,
  MessageSquarePlus,
  NotebookPen,
  Play,
  RefreshCw,
  RotateCcw,
  Wrench,
} from 'lucide-react';
import {
  api,
  getPatientProtocols,
  initiateCall,
  type CallSummaryItem,
  type CallSummaryTopic,
  type DevPatientNextCallPromptPreview,
  type DevPatientTimeTravelState,
  type DevProtocolReviewStep,
  type PatientProtocol,
} from '../../api';
import { features } from '../../config/features';
import type { ClinicalConcern } from '../../types/clinicalConcerns';
import DevPatientMemoryInspector from './DevPatientMemoryInspector';
import ClinicianInputModal from './ClinicianInputModal';

type State = DevPatientTimeTravelState & { concerns: ClinicalConcern[] };
type ReviewPhase = 'idle' | 'calling' | 'processing' | 'failed';

const TERMINAL_CALL_FAILURES = new Set(['busy', 'failed', 'no-answer', 'canceled', 'voicemail']);
const wait = (milliseconds: number) => new Promise((resolve) => window.setTimeout(resolve, milliseconds));
const getRealtimeCallSession = (sessionId: string) => api.request<{
  session: { id: string; status: string; endedAt?: string | null };
}>(`/api/voice/session/${encodeURIComponent(sessionId)}`);
const canUse = () => {
  if (!features.devPatientTools) return false;
  try {
    const user = JSON.parse(localStorage.getItem('user') || '{}');
    return ['admin', 'developer', 'dev'].includes(user.role) || user.professionalRole === 'technical_team';
  } catch {
    return false;
  }
};
const dateInput = (value?: string | null) => (value ? new Date(value) : new Date()).toISOString().slice(0, 10);
const when = (value?: string | null) => value
  ? new Date(value).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
  : 'n/a';

/**
 * Topic labels mirror the steps of the check-in, so the card reads as an agenda:
 * each carried-forward item is shown against the point Heather will raise it.
 * `misc` is the deliberate exception — held until after the whole protocol.
 */
const TOPIC_LABELS: Record<CallSummaryTopic, string> = {
  symptoms: 'Symptoms',
  weight: 'Weight',
  medications: 'Medications',
  appointments: 'Appointments',
  fluids_sodium: 'Fluids / sodium',
  misc: 'Before wrap-up',
};

const TOPIC_ORDER: CallSummaryTopic[] = [
  'symptoms', 'weight', 'medications', 'appointments', 'fluids_sodium', 'misc',
];

/** Local YYYY-MM-DD, matching how the backend keys a day rollup. */
const dayKeyOf = (value: string) => {
  const at = new Date(value);
  return `${at.getFullYear()}-${`${at.getMonth() + 1}`.padStart(2, '0')}-${`${at.getDate()}`.padStart(2, '0')}`;
};

/** A continuity note — prose plus the topics it will be raised under. */
function SummaryBody({
  summary,
  items,
  meta,
}: {
  summary: string;
  items?: CallSummaryItem[] | null;
  meta: (string | false | null | undefined)[];
}) {
  const ordered = [...(items ?? [])]
    .sort((a, b) => TOPIC_ORDER.indexOf(a.topic) - TOPIC_ORDER.indexOf(b.topic));

  return <div className="mt-3">
    <p className="whitespace-pre-wrap rounded-xl p-3 text-sm leading-relaxed" style={{ background: 'var(--cc-paper-2)', color: 'var(--cc-ink)' }}>{summary}</p>
    {ordered.length > 0 && <div className="mt-3">
      <div className="cc-eyebrow">Carried forward · raised at</div>
      <ul className="mt-1 space-y-1">
        {ordered.map((item, index) => <li key={index} className="flex flex-wrap items-baseline gap-2 text-sm">
          <span className="rounded-full px-2 py-0.5 text-xs font-semibold" style={{ background: item.topic === 'misc' ? '#F8EADB' : 'rgba(167,207,242,.22)', color: item.topic === 'misc' ? '#774f2f' : 'var(--cc-sky-deep)' }}>{TOPIC_LABELS[item.topic]}</span>
          <span style={{ color: 'var(--cc-ink)' }}>{item.detail}</span>
          {item.openLoop && <span className="rounded-full px-2 py-0.5 text-xs font-semibold" style={{ background: 'var(--cc-red-bg)', color: '#8c3829' }}>OPEN</span>}
        </li>)}
      </ul>
    </div>}
    <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs" style={{ color: 'var(--cc-ink-soft)' }}>
      {meta.filter(Boolean).map((line, index) => <span key={index}>{line}</span>)}
    </div>
  </div>;
}

/** The note produced by ONE checkpoint's call, with the step it will be raised at. */
function CheckpointSummary({ step }: { step: DevProtocolReviewStep }) {
  return <SummaryBody
    summary={step.call_summary ?? ''}
    items={step.call_summary_structured?.items}
    meta={[
      `Written ${when(step.call_summary_generated_at)}`,
      step.call_summary_model && `Model ${step.call_summary_model}`,
      step.call_summary_structured === null && step.call_summary && 'Prose only, no topic breakdown',
    ]}
  />;
}

/**
 * The continuity note for the SELECTED checkpoint's DAY, plus which opening the
 * next call will use.
 *
 * Was a single card reading the patient's one summary row, which meant every
 * checkpoint displayed the same note and each new call overwrote the previous
 * one. Summaries are stored per call since 0065, so each checkpoint kept its own.
 *
 * But a day holds more than its checkpoint call — a retry after no answer, or a
 * callback the patient asked for — and showing the checkpoint's note alone made
 * the rest of the day invisible. The headline is now the DAY: every call on it,
 * merged, once the day has closed. A day closes when it is over or when the
 * 4-call cap is reached; until then there is nothing final to show, so the card
 * falls back to this call's own note and says the day is still open.
 */
function NextCallSummaryCard({
  preview,
  step,
}: {
  preview: DevPatientNextCallPromptPreview | null;
  step?: DevProtocolReviewStep;
}) {
  if (!preview) return null;
  const { lastCallSummary: note, isReturningCheckIn } = preview;
  const badge = isReturningCheckIn
    ? { label: 'Follow-up call · short opening', bg: '#E5F0EA', fg: '#345c4c' }
    : { label: 'First call · full introduction', bg: 'rgba(167,207,242,.22)', fg: 'var(--cc-sky-deep)' };

  const day = step?.day_summary ? step : null;
  const dayCallCount = day?.day_summary_call_count ?? 0;
  const closedBecause = day?.day_summary_closed_reason === 'call_limit'
    ? 'day hit the 4-call limit'
    : 'day is over';
  // `note.calls` is patient-wide (newest first). Scope it to the SELECTED
  // checkpoint's day so a call from another day never shows up under this one —
  // both in the day rollup and in the per-call list further down. With no step
  // (the generic "next call" view) there is no day to filter by, so show all.
  const stepDayKey = step ? dayKeyOf(step.planned_at) : null;
  const dayScopedCalls = (note.calls ?? []).filter(
    (call) =>
      !stepDayKey ||
      (call.effectiveDay ?? (call.generatedAt ? dayKeyOf(call.generatedAt) : null)) === stepDayKey
  );
  // The calls this day was built from, oldest first — the same order the rollup reads in.
  const dayCalls = stepDayKey ? dayScopedCalls.slice().reverse() : [];

  return <div className="mb-5 rounded-2xl border p-4" style={{ borderColor: 'var(--cc-line)', background: 'var(--cc-card)' }}>
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="flex items-start gap-3">
        <span className="flex h-9 w-9 items-center justify-center rounded-xl" style={{ background: 'rgba(187,186,217,.22)', color: 'var(--cc-ink)' }}><NotebookPen size={17}/></span>
        <div>
          <div className="cc-eyebrow">{step ? `Day ${step.protocol_day} · ${step.label}` : 'Next call'}</div>
          <h4 className="text-base font-semibold" style={{ color: 'var(--cc-slate)' }}>{day ? `What Heather took from Day ${step!.protocol_day}` : 'What Heather took from this call'}</h4>
          <p className="text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>Carried into the next call as context, never chart truth.</p>
        </div>
      </div>
      <span className="rounded-full px-2.5 py-1 text-xs font-semibold" style={{ background: badge.bg, color: badge.fg }}>{badge.label}</span>
    </div>

    {!note.enabled
      ? <p className="mt-3 rounded-xl p-3 text-sm" style={{ background: 'var(--cc-amber-bg)', color: '#774f2f' }}>
          Last-call summaries are turned off (<code>ENABLE_LAST_CALL_SUMMARY</code>), so Heather starts the next call with no memory of this one, whatever is stored.
        </p>
      : day
        ? <>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <span className="rounded-full px-2.5 py-1 text-xs font-semibold" style={{ background: 'rgba(167,207,242,.22)', color: 'var(--cc-sky-deep)' }}>
                {dayCallCount} {dayCallCount === 1 ? 'call' : 'calls'} on this day
              </span>
              <span className="rounded-full px-2.5 py-1 text-xs font-semibold" style={{ background: 'var(--cc-green-bg)', color: '#345c4c' }}>
                Rolled up · {closedBecause}
              </span>
            </div>
            <SummaryBody
              summary={day.day_summary ?? ''}
              items={day.day_summary_structured?.items}
              meta={[
                `Written ${when(day.day_summary_generated_at)}`,
                day.day_summary_model ? `Model ${day.day_summary_model}` : 'Single call, carried over unchanged',
              ]}
            />
            {dayCalls.length > 1 && <details className="mt-3 rounded-xl border p-3" style={{ borderColor: 'var(--cc-line)' }}>
              <summary className="cursor-pointer text-[13px] font-semibold" style={{ color: 'var(--cc-sky-deep)' }}>
                The {dayCalls.length} calls this day was built from
              </summary>
              <div className="mt-2 space-y-2">
                {dayCalls.map((call, index) => <div key={call.sourceTranscriptId ?? index} className="rounded-xl p-3" style={{ background: 'var(--cc-paper-2)' }}>
                  <div className="cc-mono text-xs" style={{ color: 'var(--cc-ink-soft)' }}>Call {index + 1} · {when(call.generatedAt)}</div>
                  <p className="mt-1 whitespace-pre-wrap text-sm leading-relaxed" style={{ color: 'var(--cc-ink)' }}>{call.summary}</p>
                </div>)}
              </div>
            </details>}
          </>
        : step?.call_summary
          ? <>
              <p className="mt-3 rounded-xl p-3 text-[13px] leading-5" style={{ background: 'rgba(187,186,217,.16)', color: 'var(--cc-ink-soft)' }}>
                Day {step.protocol_day} is still open, so this is this call's own note. The day is summarised as a whole once it ends or reaches its 4-call limit.
              </p>
              <CheckpointSummary step={step}/>
            </>
          : <p className="mt-3 rounded-xl p-3 text-sm" style={{ background: 'var(--cc-paper-2)', color: 'var(--cc-ink-soft)' }}>
              {step && step.status !== 'completed'
                ? 'This checkpoint has not run yet, so it has no summary of its own.'
                : 'No summary for this checkpoint. One is written after a call that reaches a real conversation.'}
            </p>}

    {/* Every call's own note. The day rollup above is tied to a CHECKPOINT, so a
        scheduled call or a callback the patient asked for — neither of which
        runs through a checkpoint — has a summary that had nowhere to appear.
        This is the per-call record for the selected day, newest first. */}
    {note.enabled && dayScopedCalls.length > 0 && <div className="mt-4 border-t pt-3" style={{ borderColor: 'var(--cc-line)' }}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="cc-eyebrow">
          {step ? "This day's calls" : 'Every call'} · newest first
        </div>
        {typeof note.attemptsToday === 'number' && note.attemptsToday > 0 && <span className="rounded-full px-2 py-0.5 text-xs font-semibold" style={{ background: 'rgba(167,207,242,.22)', color: 'var(--cc-sky-deep)' }}>
          {note.attemptsToday} {note.attemptsToday === 1 ? 'call' : 'calls'} today
        </span>}
      </div>
      <div className="mt-2 space-y-2">
        {dayScopedCalls.map((call, index) => <div key={call.sourceTranscriptId ?? index} className="rounded-xl p-3" style={{ background: 'var(--cc-paper-2)' }}>
          <div className="cc-mono text-xs" style={{ color: 'var(--cc-ink-soft)' }}>{when(call.generatedAt)}</div>
          <p className="mt-1 whitespace-pre-wrap text-sm leading-relaxed" style={{ color: 'var(--cc-ink)' }}>{call.summary}</p>
        </div>)}
      </div>
    </div>}

    {/* What the next call actually receives — the composed block, plus the
        opening it will use. Shown so the lab and the live call cannot drift. */}
    {note.enabled && note.summary && <details className="mt-3 rounded-xl border p-3" style={{ borderColor: 'var(--cc-line)' }}>
      <summary className="cursor-pointer text-[13px] font-semibold" style={{ color: 'var(--cc-sky-deep)' }}>
        What the next call carries{note.lastCallPhrase ? ` · last call ${note.lastCallPhrase}` : ''}
      </summary>
      {note.openingInstruction && <p className="mt-2 rounded-[10px] p-2.5 text-[13px] leading-5" style={{ background: 'rgba(187,186,217,.16)', color: 'var(--cc-ink)' }}>{note.openingInstruction}</p>}
      <pre className="cc-scroll mt-2 max-h-64 overflow-auto whitespace-pre-wrap font-sans text-[13px] leading-5" style={{ color: 'var(--cc-ink-soft)' }}>{note.summary}</pre>
    </details>}
  </div>;
}

export default function DevPatientTestingPanel({ patientId }: { patientId: string }) {
  const [allowed] = useState(canUse);
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<State | null>(null);
  const [busy, setBusy] = useState(false);
  const [reviewPhase, setReviewPhase] = useState<ReviewPhase>('idle');
  const [message, setMessage] = useState<string | null>(null);
  const [startDate, setStartDate] = useState(dateInput());
  const [advanced, setAdvanced] = useState(false);
  const [prompt, setPrompt] = useState<DevPatientNextCallPromptPreview | null>(null);
  const [processingElapsed, setProcessingElapsed] = useState(0);
  const [enrolled, setEnrolled] = useState<PatientProtocol | null>(null);
  const [enrolledLoaded, setEnrolledLoaded] = useState(false);
  const [inputModalOpen, setInputModalOpen] = useState(false);
  const [trackedFeedback, setTrackedFeedback] = useState<{ id: string; status: string } | null>(null);

  const refresh = useCallback(async () => {
    if (!open) return;
    try {
      setState(await api.getDevPatientTimeTravelState(patientId) as State);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not load test lab');
    }
    // Loaded alongside the run state so the continuity note shown here always
    // reflects the latest completed checkpoint. Best-effort: a preview failure
    // must not blank out the run itself.
    try {
      setPrompt(await api.getDevPatientNextCallPrompt(patientId));
    } catch {
      setPrompt(null);
    }
    // The protocol the patient was actually enrolled on. Separate from the
    // simulated run below, which always walks the fixed HF cascade regardless
    // of what is assigned — hence shown as its own labelled line, not as the
    // heading. 'adhoc' is skipped: the calendar creates it implicitly when a
    // one-off call is scheduled, so it is not an enrolment choice.
    try {
      const protocols = await getPatientProtocols(patientId, 'active');
      setEnrolled(protocols.find((protocol) => protocol.template?.presetKey !== 'adhoc') ?? null);
    } catch {
      setEnrolled(null);
    } finally {
      setEnrolledLoaded(true);
    }
  }, [open, patientId]);

  useEffect(() => {
    if (open) void refresh();
  }, [open, refresh]);

  const review = state?.protocolReview;
  const selected = review?.steps.find((step) => step.step_order === review.run.current_step_order)
    || review?.steps.find((step) => step.status === 'ready');

  useEffect(() => {
    if (selected?.status === 'ready' || selected?.status === 'completed' || selected?.status === 'not_reached' || selected?.status === 'call_failed') {
      setReviewPhase('idle');
    }
  }, [selected?.id, selected?.status]);

  useEffect(() => {
    if (!open || selected?.status !== 'calling' || !selected.session_id) return;
    let cancelled = false;
    let timer: number | undefined;

    const processCompletedCall = async () => {
      setReviewPhase('processing');
      // Hard cap so a stuck run (failed background extraction, dead worker) can
      // never spin the poll forever — surface a retryable failure instead.
      const pollDeadline = Date.now() + 150_000;
      while (!cancelled) {
        if (Date.now() > pollDeadline) {
          setReviewPhase('failed');
          setMessage('Memory extraction is taking longer than expected. Retry this checkpoint when ready.');
          return;
        }
        try {
          const result = await api.processDevProtocolReviewStep(patientId, selected.id);
          if (cancelled) return;
          // Memory extraction now runs in the background: the endpoint returns
          // `processing: true` immediately instead of hanging on the LLM call.
          // Keep polling until it flips false, then finalize the checkpoint.
          if (result.processing) {
            await wait(2000);
            continue;
          }
          await refresh();
          setMessage(result.outcome === 'no_contact'
            ? 'Patient not reached. No memory was generated; retry this checkpoint when ready.'
            : result.outcome === 'failed'
              ? 'The call failed before checkpoint completion. No memory was generated; retry when ready.'
              : 'Memory updated. This checkpoint is ready for review.');
          return;
        } catch (error) {
          const detail = error instanceof Error ? error.message : 'Checkpoint processing failed';
          const transcriptIsFinalizing = /transcript is not ready|still active|has not finished finalizing/i.test(detail);
          if (!transcriptIsFinalizing) {
            setReviewPhase('failed');
            setMessage(detail);
            return;
          }
          await wait(2000);
        }
      }
    };

    const pollCall = async () => {
      try {
        const { session } = await getRealtimeCallSession(selected.session_id!);
        if (cancelled) return;
        if ((session.status === 'completed' && session.endedAt) || TERMINAL_CALL_FAILURES.has(session.status)) {
          await processCompletedCall();
          return;
        }
        setReviewPhase('calling');
        timer = window.setTimeout(() => void pollCall(), 2000);
      } catch {
        if (!cancelled) timer = window.setTimeout(() => void pollCall(), 4000);
      }
    };

    setReviewPhase('calling');
    void pollCall();
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [open, patientId, refresh, selected?.id, selected?.session_id, selected?.status]);

  // Elapsed-time feedback while memory extraction runs synchronously, so the
  // tester sees progress instead of an indefinite spinner and knows call 2 is
  // waiting on this step rather than hung.
  useEffect(() => {
    if (reviewPhase !== 'processing') {
      setProcessingElapsed(0);
      return;
    }
    setProcessingElapsed(0);
    const started = Date.now();
    const timer = window.setInterval(() => {
      setProcessingElapsed(Math.round((Date.now() - started) / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [reviewPhase]);

  // Poll the submitted feedback until triage lands (or fails), so the header
  // chip can flip from "Triaging…" to a link to the Product Feedback board.
  useEffect(() => {
    if (!trackedFeedback || (trackedFeedback.status !== 'submitted' && trackedFeedback.status !== 'triaging')) return;
    let cancelled = false;
    const timer = window.setInterval(async () => {
      try {
        const result = await api.getClinicianFeedback(trackedFeedback.id);
        if (!cancelled) setTrackedFeedback({ id: trackedFeedback.id, status: result.feedback.status });
      } catch {
        // transient — keep polling
      }
    }, 3000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [trackedFeedback]);

  if (!allowed) return null;

  const action = async (fn: () => Promise<unknown>, success: string) => {
    try {
      setBusy(true);
      setMessage(null);
      await fn();
      setMessage(success);
      await refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Action failed');
    } finally {
      setBusy(false);
    }
  };
  const start = () => action(
    () => api.startDevProtocolReview(patientId, `${startDate}T09:00:00`),
    'Protocol review started at Day 0.'
  );
  const launch = async (step: DevProtocolReviewStep) => {
    try {
      await api.prepareDevProtocolReviewStep(patientId, step.id);
      const result = await initiateCall(patientId, 'Dev Protocol Reviewer', undefined, undefined, {
        callVariant: step.variant === 'base' ? undefined : step.variant,
        useDevPatientClock: true,
        devProtocolReviewStepId: step.id,
      });
      if (!result.sessionId) throw new Error('The protocol tester requires a realtime call session');
    } catch (error) {
      setReviewPhase('failed');
      await refresh();
      throw error;
    }
  };
  const nextStep = selected
    ? review?.steps.find((step) => step.kind === 'core' && step.step_order === selected.step_order + 1)
    : undefined;
  // Redo also clears the stored continuity note, because it was generated from
  // the call being discarded. Say so explicitly — otherwise it looks like Heather
  // silently lost her memory of the patient.
  //
  // Redo only resets. It deliberately does NOT place the call: the panel
  // collapses back to the clean start-call state and waits, so the call is
  // always placed by an explicit click.
  const redo = async (step: DevProtocolReviewStep) => {
    try {
      setBusy(true);
      setMessage(null);
      const result = await api.rerunDevProtocolReviewStep(patientId, step.id);
      setMessage(result.clearedLastCallSummary
        ? 'Checkpoint reset and last-call summary cleared. Heather starts this call with no memory of the discarded one. Start the call when you are ready.'
        : 'Checkpoint reset. Start the call when you are ready.');
      await refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Action failed');
    } finally {
      setBusy(false);
    }
  };
  const goNext = (step: DevProtocolReviewStep) => action(
    () => api.selectDevProtocolReviewStep(patientId, step.id),
    `Day ${step.protocol_day} is ready.`
  );

  if (!open) {
    return <section className="cc-card overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-4 p-5" style={{ background: 'linear-gradient(135deg, rgba(167,207,242,.22), rgba(187,186,217,.12))' }}>
        <div className="flex min-w-0 flex-1 gap-3"><span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl" style={{ background: 'var(--cc-slate)', color: 'white' }}><Wrench size={18}/></span><div className="min-w-0"><div className="cc-eyebrow">Developer tools</div><h3 className="cc-display" style={{ fontSize: 18, fontWeight: 600, color: 'var(--cc-slate)' }}>Patient test lab</h3><p className="mt-0.5 text-[13px] leading-snug" style={{ color: 'var(--cc-ink-soft)' }}>Run and audit the HF protocol one simulated checkpoint at a time.</p></div></div>
        <button type="button" onClick={() => setOpen(true)} className="cc-btn cc-btn--primary min-h-[40px]">Open test lab</button>
      </div>
    </section>;
  }

  return <section className="cc-card overflow-hidden">
    <header className="border-b p-5" style={{ borderColor: 'var(--cc-line)', background: 'linear-gradient(135deg, rgba(167,207,242,.24), rgba(253,182,170,.14))' }}>
      <div className="flex flex-wrap items-start justify-between gap-3"><div><div className="cc-eyebrow">Developer tools · protocol review</div><h3 className="cc-display" style={{ fontSize: 18, fontWeight: 600, color: 'var(--cc-slate)' }}>HF post-discharge cascade</h3><p className="mt-1 text-sm" style={{ color: 'var(--cc-ink-soft)' }}>{review ? (selected?.kind === 'drill' ? `Optional drill · ${selected.label} · furthest completed ${review.run.furthest_completed_order} of 10` : `Checkpoint ${selected?.step_order ?? review.run.current_step_order} of 10 · furthest completed ${review.run.furthest_completed_order} of 10`) : 'Start a clean, simulated protocol review run.'}</p></div><div className="flex flex-wrap items-center gap-2">
        {trackedFeedback && (trackedFeedback.status === 'submitted' || trackedFeedback.status === 'triaging')
          && <span className="inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold" style={{ background: 'rgba(167,207,242,.22)', color: 'var(--cc-sky-deep)' }}><LoaderCircle className="animate-spin" size={12}/> Triaging feedback…</span>}
        {trackedFeedback?.status === 'triaged'
          && <a href="/product-feedback" className="inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold" style={{ background: 'var(--cc-green-bg)', color: '#345c4c' }}><CheckCircle2 size={12}/> Feedback triaged. View proposals</a>}
        {trackedFeedback?.status === 'triage_failed'
          && <span className="inline-flex items-center rounded-full px-3 py-1.5 text-xs font-semibold" style={{ background: 'var(--cc-red-bg)', color: '#8c3829' }}>Triage failed. Retry from the board</span>}
        <button type="button" onClick={() => setInputModalOpen(true)} className="cc-btn min-h-[40px]"><MessageSquarePlus size={15}/> Clinician input</button>
        <button type="button" onClick={() => void refresh()} className="cc-btn min-h-[40px]"><RefreshCw size={14}/> Refresh</button>
      </div></div>
      {enrolledLoaded && <div className="mt-3 flex flex-wrap items-baseline gap-x-2 gap-y-1 text-sm">
        <span className="cc-eyebrow">Enrolled protocol</span>
        {enrolled
          ? <>
              <span className="font-semibold" style={{ color: 'var(--cc-ink)' }}>{enrolled.template?.name ?? 'Unnamed template'}</span>
              {enrolled.template?.presetKey && <span className="rounded-full px-2 py-0.5 text-xs font-semibold" style={{ background: 'rgba(167,207,242,.22)', color: 'var(--cc-sky-deep)' }}>{enrolled.template.presetKey}</span>}
            </>
          : <span style={{ color: '#774f2f' }}>None assigned. This patient was enrolled without an active protocol.</span>}
      </div>}
      {review && selected && <div className="mt-4 grid gap-2 sm:grid-cols-3"><div className="rounded-xl bg-white/75 p-3"><div className="cc-eyebrow">Current checkpoint</div><div className="mt-1 font-semibold">Day {selected.protocol_day} · {selected.label}</div></div><div className="rounded-xl bg-white/75 p-3"><div className="cc-eyebrow">Simulated time</div><div className="mt-1 font-semibold">{when(selected.planned_at)}</div></div><div className="rounded-xl bg-white/75 p-3"><div className="cc-eyebrow">Purpose</div><div className="mt-1 text-sm">{selected.purpose}</div></div></div>}
    </header>
    <div className="p-5">
      {!review ? <div className="rounded-2xl border p-5" style={{ borderColor: 'var(--cc-line)', background: 'var(--cc-paper-2)' }}><div className="flex items-start gap-3"><CalendarDays className="mt-0.5 shrink-0" size={20} style={{ color: 'var(--cc-sky-deep)' }}/><div className="min-w-0"><h4 className="text-base font-semibold" style={{ color: 'var(--cc-slate)' }}>Start a protocol review</h4><p className="mt-1 text-sm" style={{ color: 'var(--cc-ink-soft)' }}>This clears interaction history, retains the patient profile, captures Day 0, and schedules calls at 9:00 AM local time.</p><div className="mt-3 flex flex-wrap gap-2"><input type="date" aria-label="Review start date" value={startDate} onChange={(event) => setStartDate(event.target.value)} className="h-10 rounded-[10px] border bg-white px-3 text-sm" style={{ borderColor: 'var(--cc-line-strong)' }}/><button type="button" disabled={busy} onClick={() => void start()} className="cc-btn cc-btn--primary min-h-[40px]">Start clean review</button></div></div></div></div> : <>
        <div className="mb-5 overflow-x-auto"><div className="flex min-w-max items-stretch gap-2">{review.steps.map((step, index) => { const prior = review.steps[index - 1]; const gap = prior ? Math.round((new Date(step.planned_at).getTime() - new Date(prior.planned_at).getTime()) / 86_400_000) : 0; return <button key={step.id} disabled={step.status === 'locked' || busy} onClick={() => void action(() => api.selectDevProtocolReviewStep(patientId, step.id), `Viewing Day ${step.protocol_day}.`)} className="w-36 rounded-xl border p-3 text-left disabled:opacity-45" style={{ borderColor: selected?.id === step.id ? 'var(--cc-sky-deep)' : 'var(--cc-line)', background: selected?.id === step.id ? 'rgba(167,207,242,.20)' : 'var(--cc-card)' }}><div className="cc-eyebrow">{step.kind === 'drill' ? 'Optional drill' : `Checkpoint ${step.step_order}`}</div><div className="mt-1 text-sm font-semibold">Day {step.protocol_day}</div><div className="text-xs">{step.label}</div><div className="mt-1 text-xs" style={{ color: 'var(--cc-ink-soft)' }}>{prior ? (gap === 0 ? 'Same day' : `${gap} day${gap === 1 ? '' : 's'} after previous`) : 'Protocol start'}</div><div className="mt-2 text-xs capitalize" style={{ color: 'var(--cc-sky-deep)' }}>{step.status}</div></button>; })}</div></div>
        {selected && <div className="mb-5 rounded-2xl border p-4" style={{ borderColor: 'var(--cc-line)', background: 'var(--cc-paper-2)' }}>
          {selected.status === 'ready' && <button disabled={busy} onClick={() => void action(() => launch(selected), 'Call started. This page will process the result automatically when it ends.')} className="cc-btn cc-btn--primary min-h-[40px]"><Play size={15}/> Start call</button>}
          {selected.status === 'calling' && reviewPhase === 'calling' && <div className="flex items-center gap-3" role="status"><span className="flex h-10 w-10 items-center justify-center rounded-full" style={{ background: 'rgba(167,207,242,.28)', color: 'var(--cc-sky-deep)' }}><LoaderCircle className="animate-spin" size={19}/></span><div><div className="font-semibold">Call in progress</div><div className="text-sm" style={{ color: 'var(--cc-ink-soft)' }}>When the call ends, memory processing will start automatically.</div></div></div>}
          {selected.status === 'calling' && reviewPhase === 'processing' && <div className="flex items-center gap-3" role="status" aria-live="polite"><span className="flex h-10 w-10 items-center justify-center rounded-full" style={{ background: 'rgba(253,182,170,.24)', color: '#D2553F' }}><LoaderCircle className="animate-spin" size={19}/></span><div><div className="font-semibold">Processing call and updating memory… <span className="tabular-nums font-normal" style={{ color: 'var(--cc-ink-soft)' }}>{processingElapsed}s</span></div><div className="text-sm" style={{ color: 'var(--cc-ink-soft)' }}>Extracting memory from this call, usually 10–30s. The next checkpoint unlocks automatically once it finishes.{processingElapsed >= 45 ? ' Still working; a slow extraction can take up to ~90s before it retries.' : ''}</div></div></div>}
          {selected.status === 'calling' && reviewPhase === 'failed' && <div><div className="mb-3 text-sm" style={{ color: 'var(--cc-red)' }}>This checkpoint could not finish automatically.</div><button disabled={busy} onClick={() => void redo(selected)} className="cc-btn min-h-[40px]"><RotateCcw size={15}/> Redo</button></div>}
          {selected.status === 'not_reached' && <div><div className="font-semibold" style={{ color: 'var(--cc-amber)' }}>Patient not reached</div><div className="mt-1 text-sm" style={{ color: 'var(--cc-ink-soft)' }}>This attempt is complete, but there was no patient conversation, transcript-derived memory, or checkpoint advancement.</div><button disabled={busy} onClick={() => void redo(selected)} className="cc-btn mt-3 min-h-[40px]"><RotateCcw size={15}/> Retry checkpoint</button></div>}
          {selected.status === 'call_failed' && <div><div className="font-semibold" style={{ color: 'var(--cc-red)' }}>Call failed</div><div className="mt-1 text-sm" style={{ color: 'var(--cc-ink-soft)' }}>The call ended before the checkpoint could complete. No memory was generated and the next checkpoint remains locked.</div><button disabled={busy} onClick={() => void redo(selected)} className="cc-btn mt-3 min-h-[40px]"><RotateCcw size={15}/> Retry checkpoint</button></div>}
          {selected.status === 'completed' && <div className="flex flex-wrap items-center justify-between gap-3"><div className="flex items-center gap-2 text-sm font-semibold" style={{ color: 'var(--cc-green)' }}><CheckCircle2 size={18}/> Memory updated</div><div className="flex flex-wrap gap-2"><button disabled={busy} onClick={() => void redo(selected)} className="cc-btn min-h-[40px]"><RotateCcw size={15}/> Redo</button>{nextStep && <button disabled={busy} onClick={() => void goNext(nextStep)} className="cc-btn cc-btn--primary min-h-[40px]">Next <ArrowRight size={15}/></button>}</div></div>}
        </div>}
        {/* Gated on 'completed' like the memory inspector below it. Rendering
            unconditionally meant a redone checkpoint kept showing a summary card
            reading "has not run yet", so the screen never collapsed back to the
            clean start-call state. */}
        {selected?.status === 'completed' && <NextCallSummaryCard preview={prompt} step={selected}/>}
        {selected?.status === 'completed' && <DevPatientMemoryInspector topicStates={state?.topicStates || []} memoryEvents={state?.memoryEvents || []} loops={state?.loops || []} concerns={state?.concerns || []} agendaPreview={state?.agenda?.criticalContext} newSourceTranscriptId={selected.transcript_id}/>}
      </>}
      <details className="mt-6 rounded-xl border p-4" style={{ borderColor: 'var(--cc-line)' }} open={advanced}><summary onClick={() => setAdvanced(!advanced)} className="cursor-pointer text-sm font-semibold" style={{ color: 'var(--cc-slate)' }}>Advanced test utilities</summary><p className="mt-2 text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>{review ? 'Clearing history ends the active protocol review and removes its completed calls. ' : ''}External sent SMS, pages, and Twilio artifacts cannot be undone.</p><div className="mt-3 flex flex-wrap gap-2"><button disabled={busy} onClick={() => void action(() => api.clearDevPatientHistory(patientId), 'History cleared.')} className="cc-btn cc-btn--danger cc-btn--sm min-h-[36px]"><AlertTriangle size={14}/> Clear all history</button><button onClick={() => api.getDevPatientNextCallPrompt(patientId).then(setPrompt)} className="cc-btn cc-btn--sm min-h-[36px]">Inspect next prompt</button>{selected?.status === 'completed' && <><button disabled={busy} onClick={() => void action(() => api.addDevProtocolReviewDrill(patientId, selected.id, 'recheck'), 'Re-check drill added.')} className="cc-btn cc-btn--sm min-h-[36px]">Add re-check drill</button><button disabled={busy} onClick={() => void action(() => api.addDevProtocolReviewDrill(patientId, selected.id, 'med_change_safety'), 'Medication safety drill added.')} className="cc-btn cc-btn--sm min-h-[36px]">Add med-change drill</button></>}</div>{prompt && <pre className="cc-scroll mt-3 max-h-64 overflow-auto whitespace-pre-wrap rounded-[10px] p-3 font-sans text-[13px] leading-5" style={{ background: 'var(--cc-paper-2)', color: 'var(--cc-ink-soft)' }}>{prompt.systemPrompt}</pre>}</details>
      {message && <div className={`cc-banner mt-4 ${/failed|could not|ended with status/i.test(message) ? 'cc-banner--error' : 'cc-banner--info'}`} role="status">{message}</div>}
    </div>
    {inputModalOpen && <ClinicianInputModal
      patientId={patientId}
      runId={review?.run.id ?? null}
      defaultStepId={
        // The just-heard call first: the selected step if it completed with a
        // transcript, else the latest completed step in the run.
        (selected?.status === 'completed' && selected.transcript_id ? selected.id : undefined)
          ?? [...(review?.steps ?? [])].reverse().find((step) => step.status === 'completed' && step.transcript_id)?.id
          ?? null
      }
      onClose={() => setInputModalOpen(false)}
      onSubmitted={(feedbackId) => setTrackedFeedback({ id: feedbackId, status: 'submitted' })}
    />}
  </section>;
}
