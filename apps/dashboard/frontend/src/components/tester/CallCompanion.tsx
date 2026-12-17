/**
 * Tester workflow (/try): "Transcript & notes" (Dec 7, 2026).
 *
 * One button, one sheet with two tabs:
 *  - Transcript: the call as Heather's transcript records it, drawn with the
 *    clinician dashboard's own bubble. While the call is live it refreshes
 *    every few seconds; afterwards it is the finished call. Read-only here:
 *    lines are graded on the review screen.
 *    Dec 11, 2026 (FEATURE_CALL_THINKING): above each of Heather's lines, a
 *    folded "What Heather had in mind" (her instruction changes, the checks she
 *    ran and their answers), plus her starting prompt. Hidden when off.
 *    Dec 14, 2026 (FEATURE_TESTER_REPLY_RETRY): once the call has ended, "Try a
 *    different reply" under each of Heather's lines (RetryPanel), and "Call me
 *    again with my corrections" above the transcript (CoachedCalls), with a
 *    switch between the original call and each coached call. Hidden when off.
 *  - My notes: a box the tester can type into during the call and after it,
 *    so nothing they wanted to say about an early part of a long call is lost.
 *    The notes go out with that call's answers.
 *
 * On the closing questions the sheet can switch between call 1 and call 2.
 */
import { useEffect, useRef, useState } from 'react';
import type { CallThinkingView } from '../../api/call-thinking';
import { TesterApiError, testerApi } from '../../lib/tester/api';
import type { TesterCallStep, TesterSessionView, TesterTranscriptView } from '../../lib/tester/types';
import { TranscriptBubble } from '../transcript/TranscriptBubble';
import { PromptViewerOverlay, ThinkingFold } from '../command-center/CallThinking';
import { retriesByLine, type TesterRetriesView } from '../../lib/tester/retry';
import { CoachedCalls } from './CoachedCalls';
import { RetryLink, RetryPanel } from './RetryPanel';
import { C } from './palette';
import { BottomSheet } from './ui';

const LIVE_POLL_MS = 3000;
const NOTES_MAX_CHARS = 4000;
const STEP_LABEL: Record<TesterCallStep, string> = { teach_back: 'Call 1', follow_up: 'Call 2' };

/** The call whose transcript to show for a step: the one in flight, else the finished one. */
export function companionCallId(session: TesterSessionView, step: TesterCallStep): string | null {
  const view = session.steps[step];
  if (view.current?.status === 'in_progress') return view.current.id;
  return view.review?.id ?? null;
}

export function CompanionButton({ onClick, live }: { onClick: () => void; live?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex h-11 w-full items-center justify-center gap-2 rounded-full text-[14px] font-semibold transition active:scale-[0.985]"
      style={{ color: C.skyDeep, background: 'rgba(255,255,255,0.85)', boxShadow: 'inset 0 0 0 1px rgba(78,123,166,0.28)' }}
    >
      <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
        <path d="M14 3v5h5M9 13h6M9 17h4" />
      </svg>
      Transcript &amp; notes
      {live ? (
        <span className="ml-1 flex items-center gap-1 rounded-full px-2 py-[1px] text-[11px] font-semibold" style={{ background: C.coralTint, color: C.coralDeep }}>
          <span className="h-1.5 w-1.5 animate-pulse rounded-full" style={{ background: C.coralDeep }} />
          Live
        </span>
      ) : null}
    </button>
  );
}

function TranscriptTab({
  session,
  callId,
  onRetriesChanged,
}: {
  session: TesterSessionView;
  callId: string | null;
  /** A try was made or rated (the coached-call card reads its corrections again). */
  onRetriesChanged?: () => void;
}) {
  const [transcript, setTranscript] = useState<TesterTranscriptView | null>(null);
  const [error, setError] = useState('');
  const [thinking, setThinking] = useState<CallThinkingView | null>(null);
  const [showThinking, setShowThinking] = useState(true);
  const [promptIndex, setPromptIndex] = useState<number | null>(null);
  const [retries, setRetries] = useState<TesterRetriesView | null>(null);
  const [retryTurn, setRetryTurn] = useState<number | null>(null);
  const end = useRef<HTMLDivElement | null>(null);
  const seen = useRef(0);

  useEffect(() => {
    setTranscript(null);
    setError('');
    setThinking(null);
    setPromptIndex(null);
    setRetries(null);
    setRetryTurn(null);
    seen.current = 0;
    if (!callId) return undefined;
    let cancelled = false;
    let timer: number | null = null;
    // Off (404) or failing: the plain transcript, and no more asking. Asked again
    // only when a new line arrived or the call ended (the public rate limit).
    let thinkingOn = true;
    let thinkingKey = '';
    const loadThinking = async (next: TesterTranscriptView) => {
      const key = `${next.turns.length}:${next.live ? 'live' : 'done'}`;
      // No line yet = maybe no transcript yet (the endpoint 404s): wait for the first one.
      if (!thinkingOn || key === thinkingKey || next.turns.length === 0) return;
      thinkingKey = key;
      try {
        const view = await testerApi.thinking(callId);
        if (!cancelled) setThinking(view.recorded ? view : null);
      } catch (error) {
        if (error instanceof TesterApiError && error.status === 404) thinkingOn = false;
        else thinkingKey = ''; // a passing error: ask again on the next poll
      }
    };
    const load = async () => {
      try {
        const next = await testerApi.transcript(callId);
        if (cancelled) return;
        setTranscript(next);
        setError('');
        await loadThinking(next);
        if (cancelled) return;
        // Finished call: the tries (404 = the feature is off; the link stays hidden).
        if (!next.live && next.turns.length > 0) {
          testerApi
            .retries(callId)
            .then((view) => {
              if (!cancelled) setRetries(view);
            })
            .catch(() => undefined);
        }
        if (next.live) timer = window.setTimeout(() => void load(), LIVE_POLL_MS);
      } catch {
        if (cancelled) return;
        setError('The transcript could not be loaded. It will try again.');
        timer = window.setTimeout(() => void load(), LIVE_POLL_MS * 2);
      }
    };
    void load();
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [callId]);

  // Follow new lines as they arrive on a live call.
  useEffect(() => {
    const count = transcript?.turns.length ?? 0;
    if (count > seen.current && seen.current > 0) end.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    seen.current = count;
  }, [transcript?.turns.length]);

  if (!callId) {
    return (
      <p className="py-8 text-center text-[14px]" style={{ color: C.body }}>
        There is no call to show yet. The transcript appears here once Heather calls.
      </p>
    );
  }
  if (!transcript) {
    return error ? (
      <p className="py-8 text-center text-[14px]" style={{ color: C.coralDeep }}>
        {error}
      </p>
    ) : (
      <p className="py-8 text-center text-[14px]" style={{ color: C.muted }}>
        Loading the transcript…
      </p>
    );
  }

  const initials = (session.firstName.trim()[0] ?? '?').toUpperCase();
  const mind = thinking && showThinking ? thinking : null;
  const triesByLine = retries ? retriesByLine(retries.retries) : {};
  const retryLine = retryTurn !== null ? transcript.turns.find((turn) => turn.idx === retryTurn) : undefined;
  return (
    <div className="cc-portal">
      {thinking ? (
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setPromptIndex(0)}
            className="h-9 rounded-full px-4 text-[13px] font-semibold"
            style={{ background: '#FFFFFF', color: C.skyDeep, boxShadow: 'inset 0 0 0 1px rgba(78,123,166,0.28)' }}
          >
            Heather's starting prompt
          </button>
          <button
            type="button"
            aria-pressed={showThinking}
            onClick={() => setShowThinking((v) => !v)}
            className="h-9 rounded-full px-4 text-[13px] font-semibold"
            style={{ background: showThinking ? C.skyTint : '#FFFFFF', color: showThinking ? '#2F5E8C' : C.body, boxShadow: `inset 0 0 0 1px ${C.line}` }}
          >
            {showThinking ? 'Hide what she had in mind' : 'Show what she had in mind'}
          </button>
        </div>
      ) : null}
      {transcript.live ? (
        <div className="mb-3 rounded-2xl px-4 py-2.5 text-[13px] leading-[1.5]" style={{ background: C.skyTint, color: '#2F5E8C' }}>
          The call is live. New lines appear a few seconds after they are said.
        </div>
      ) : null}
      {transcript.turns.length === 0 ? (
        <p className="py-6 text-center text-[14px]" style={{ color: C.body }}>
          {transcript.live ? 'Nothing has been said yet.' : 'Nothing was said on this call.'}
        </p>
      ) : (
        <div className="flex flex-col gap-4 rounded-2xl px-3 py-4" style={{ background: 'var(--cc-paper-2, #f1f3f5)' }}>
          {transcript.turns.map((turn) => (
            <div key={turn.idx} className="flex flex-col gap-2">
              {mind ? <ThinkingFold items={mind.beforeLine[String(turn.idx)] ?? []} onOpenPrompt={setPromptIndex} /> : null}
              <TranscriptBubble role={turn.role} text={turn.text} patientInitials={initials} patientLabel="You" />
              {retries && !transcript.live && turn.role === 'assistant' ? (
                <RetryLink tries={triesByLine[turn.idx]?.length ?? 0} onClick={() => setRetryTurn(turn.idx)} />
              ) : null}
            </div>
          ))}
          {mind ? (
            <ThinkingFold
              items={mind.afterLastLine}
              onOpenPrompt={setPromptIndex}
              title={transcript.live ? 'Right now: what she has in mind next' : 'After her last line'}
            />
          ) : null}
        </div>
      )}
      {thinking && promptIndex !== null ? (
        <PromptViewerOverlay
          prompts={thinking.prompts}
          index={promptIndex}
          onIndex={setPromptIndex}
          onClose={() => setPromptIndex(null)}
          note="Recorded on this call: the exact instructions Heather was working from."
        />
      ) : null}
      {retries && retryLine && callId ? (
        <RetryPanel
          key={retryLine.idx}
          callId={callId}
          view={retries}
          turnIdx={retryLine.idx}
          originalText={retryLine.text}
          onClose={() => setRetryTurn(null)}
          onCreated={(retry, remaining) => {
            setRetries((current) => (current ? { ...current, retries: [...current.retries, retry], remaining } : current));
            onRetriesChanged?.();
          }}
          onVerdict={(retry) => {
            setRetries((current) =>
              current ? { ...current, retries: current.retries.map((item) => (item.id === retry.id ? retry : item)) } : current
            );
            onRetriesChanged?.();
          }}
        />
      ) : null}
      <div ref={end} />
    </div>
  );
}

function NotesTab({ step, notes, onNotes }: { step: TesterCallStep; notes: string; onNotes: (step: TesterCallStep, text: string) => void }) {
  return (
    <div>
      <p className="text-[13.5px] leading-[1.55]" style={{ color: C.body }}>
        Jot down anything you notice, during the call or after it. Your notes are kept and sent with your answers about {STEP_LABEL[step].toLowerCase()}.
      </p>
      <textarea
        value={notes}
        onChange={(event) => onNotes(step, event.target.value)}
        placeholder="For example: She explained the new medicine well, but rushed the warning signs."
        rows={9}
        maxLength={NOTES_MAX_CHARS}
        className="mt-3 w-full resize-none rounded-2xl border bg-white px-4 py-3 text-[16px] leading-[1.5] outline-none focus:border-[#4E7BA6] focus:shadow-[0_0_0_4px_rgba(167,207,242,0.45)]"
        style={{ borderColor: C.line, color: C.ink }}
      />
      <div className="mt-1 text-right text-[12px]" style={{ color: C.muted }}>
        Saved as you type
      </div>
    </div>
  );
}

export function CompanionSheet({
  open,
  onClose,
  session,
  steps,
  initialStep,
  notes,
  onNotes,
}: {
  open: boolean;
  onClose: () => void;
  session: TesterSessionView;
  /** The calls the sheet can show (one, or both on the closing questions). */
  steps: TesterCallStep[];
  initialStep: TesterCallStep;
  notes: Record<TesterCallStep, string>;
  onNotes: (step: TesterCallStep, text: string) => void;
}) {
  const [tab, setTab] = useState<'transcript' | 'notes'>('transcript');
  const [step, setStep] = useState<TesterCallStep>(initialStep);
  // Coached re-calls: which call's transcript is shown (null = the step's own call).
  const [viewCallId, setViewCallId] = useState<string | null>(null);
  const [retriesVersion, setRetriesVersion] = useState(0);
  useEffect(() => {
    if (open) setStep(initialStep);
  }, [open, initialStep]);
  const rootCallId = companionCallId(session, step);
  const rootLive = session.steps[step].current?.status === 'in_progress' && session.steps[step].current?.id === rootCallId;
  useEffect(() => {
    setViewCallId(null);
  }, [rootCallId, step]);
  const shownCallId = viewCallId ?? rootCallId;

  const tabButton = (value: 'transcript' | 'notes', label: string) => {
    const selected = tab === value;
    return (
      <button
        type="button"
        role="tab"
        aria-selected={selected}
        onClick={() => setTab(value)}
        className="h-10 flex-1 rounded-full text-[14px] font-semibold transition"
        style={{ background: selected ? '#FFFFFF' : 'transparent', color: selected ? C.ink : C.body, boxShadow: selected ? '0 1px 3px rgba(31,42,55,0.12)' : 'none' }}
      >
        {label}
      </button>
    );
  };

  return (
    <BottomSheet open={open} onClose={onClose} title={steps.length > 1 ? 'Transcripts & notes' : `${STEP_LABEL[step]}: transcript & notes`} tall>
      {steps.length > 1 ? (
        <div className="mb-3 flex gap-2">
          {steps.map((candidate) => (
            <button
              key={candidate}
              type="button"
              aria-pressed={step === candidate}
              onClick={() => setStep(candidate)}
              className="h-9 rounded-full px-4 text-[13.5px] font-semibold"
              style={{
                background: step === candidate ? C.skyTint : '#FFFFFF',
                color: step === candidate ? '#2F5E8C' : C.body,
                boxShadow: step === candidate ? `inset 0 0 0 2px ${C.skyDeep}` : `inset 0 0 0 1px ${C.line}`,
              }}
            >
              {STEP_LABEL[candidate]}
            </button>
          ))}
        </div>
      ) : null}
      <div className="mb-4 flex gap-1 rounded-full p-1" role="tablist" style={{ background: '#EEF1F5' }}>
        {tabButton('transcript', 'Transcript')}
        {tabButton('notes', 'My notes')}
      </div>
      {tab === 'transcript' ? (
        <>
          {rootCallId && !rootLive ? (
            <CoachedCalls
              rootCallId={rootCallId}
              viewingCallId={shownCallId ?? rootCallId}
              onView={(callId) => setViewCallId(callId === rootCallId ? null : callId)}
              refreshKey={retriesVersion}
            />
          ) : null}
          <TranscriptTab session={session} callId={shownCallId} onRetriesChanged={() => setRetriesVersion((value) => value + 1)} />
        </>
      ) : (
        <NotesTab step={step} notes={notes[step]} onNotes={onNotes} />
      )}
    </BottomSheet>
  );
}
