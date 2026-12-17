/**
 * /try coached re-calls (Dec 14, 2026, FEATURE_TESTER_REPLY_RETRY).
 *
 * Shown above the transcript of a finished call. Lists the corrections the
 * tester rated "Better", and "Call me again with my corrections": Heather calls
 * again for the same call, with those corrections added to her instructions,
 * so the tester can hear whether she follows them. Up to 3 per call; extra
 * calls (no questions, no try used). The tester can switch the transcript
 * between the original call and each coached call. Hidden when off (404).
 */
import { useEffect, useState } from 'react';
import { TesterApiError, testerApi } from '../../lib/tester/api';
import {
  coachedCallInFlight,
  coachedCallStatusText,
  type TesterCoachingView,
} from '../../lib/tester/retry';
import { C } from './palette';

const POLL_MS = 4000;

export function CoachedCalls({
  rootCallId,
  viewingCallId,
  onView,
  refreshKey,
}: {
  rootCallId: string;
  /** The call whose transcript is shown (the original or a coached one). */
  viewingCallId: string;
  onView: (callId: string) => void;
  /** Bumped when a try or a verdict changed, so the corrections list is read again. */
  refreshKey: number;
}) {
  const [view, setView] = useState<TesterCoachingView | null>(null);
  const [off, setOff] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [showList, setShowList] = useState(false);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    setView(null);
    setOff(false);
  }, [rootCallId]);

  useEffect(() => {
    if (off) return undefined;
    let cancelled = false;
    let timer: number | null = null;
    testerApi
      .coaching(rootCallId)
      .then((next) => {
        if (cancelled) return;
        setView(next);
        if (coachedCallInFlight(next)) timer = window.setTimeout(() => setTick((value) => value + 1), POLL_MS);
      })
      .catch((err) => {
        if (cancelled) return;
        if (err instanceof TesterApiError && err.status === 404) setOff(true);
        else timer = window.setTimeout(() => setTick((value) => value + 1), POLL_MS * 2);
      });
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [rootCallId, refreshKey, tick, off]);

  if (off || !view) return null;
  const live = coachedCallInFlight(view);

  const start = async () => {
    setBusy(true);
    setError('');
    try {
      const next = await testerApi.startCoachedCall(rootCallId);
      setView(next);
      onView(next.callId);
      setTick((value) => value + 1);
    } catch (err) {
      setError(err instanceof TesterApiError ? err.message : 'The call could not be placed. Please try again.');
    } finally {
      setBusy(false);
    }
  };

  const cancel = async () => {
    if (!live) return;
    setBusy(true);
    try {
      await testerApi.cancelCall(live.id);
    } catch {
      // The next read shows how it ended.
    } finally {
      setBusy(false);
      setTick((value) => value + 1);
    }
  };

  const tab = (callId: string, label: string) => {
    const selected = viewingCallId === callId;
    return (
      <button
        key={callId}
        type="button"
        aria-pressed={selected}
        onClick={() => onView(callId)}
        className="h-8 rounded-full px-3 text-[12.5px] font-semibold"
        style={{
          background: selected ? C.skyTint : '#FFFFFF',
          color: selected ? '#2F5E8C' : C.body,
          boxShadow: selected ? `inset 0 0 0 2px ${C.skyDeep}` : `inset 0 0 0 1px ${C.line}`,
        }}
      >
        {label}
      </button>
    );
  };

  return (
    <div className="mb-4 rounded-2xl px-4 py-3.5" style={{ background: '#FFFFFF', boxShadow: `inset 0 0 0 1px ${C.line}` }}>
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="text-[14.5px] font-semibold" style={{ color: C.ink }}>
            Call me again with my corrections
          </div>
          <div className="mt-0.5 text-[12.5px] leading-[1.5]" style={{ color: C.muted }}>
            Heather calls you again for this call, with the versions you rated "Better", so you can hear if she follows them.
            {' '}
            {view.used} of {view.max} used.
          </div>
        </div>
      </div>

      <button
        type="button"
        onClick={() => setShowList((value) => !value)}
        className="mt-2 text-[13px] font-semibold"
        style={{ color: C.skyDeep }}
        aria-expanded={showList}
      >
        {view.corrections.length === 0
          ? 'No corrections yet'
          : `${view.corrections.length} ${view.corrections.length === 1 ? 'correction' : 'corrections'} ready ${showList ? '▴' : '▾'}`}
      </button>
      {showList && view.corrections.length > 0 ? (
        <ul className="mt-2 flex flex-col gap-2">
          {view.corrections.map((correction) => (
            <li key={correction.retryId} className="rounded-xl px-3 py-2 text-[13px] leading-[1.5]" style={{ background: '#F7F9FB' }}>
              <div style={{ color: C.muted }}>Earlier: {correction.originalText}</div>
              <div className="mt-0.5" style={{ color: C.ink }}>
                Say it more like: {correction.newText}
              </div>
            </li>
          ))}
        </ul>
      ) : null}

      {live ? (
        <div className="mt-3 flex flex-wrap items-center gap-2 rounded-xl px-3 py-2.5" style={{ background: C.skyTint }}>
          <span className="h-2 w-2 animate-pulse rounded-full" style={{ background: C.skyDeep }} />
          <span className="text-[13.5px] font-semibold" style={{ color: '#2F5E8C' }}>
            Heather is calling you with your corrections.
          </span>
          <button type="button" onClick={() => void cancel()} disabled={busy} className="ml-auto text-[13px] font-semibold underline" style={{ color: C.coralDeep }}>
            Cancel this call
          </button>
        </div>
      ) : (
        <>
          <button
            type="button"
            onClick={() => void start()}
            disabled={!view.canStart || busy}
            className="mt-3 h-11 w-full rounded-full text-[14.5px] font-semibold text-white transition active:scale-[0.985] disabled:opacity-45"
            style={{ background: C.skyDeep }}
          >
            {busy ? 'Placing the call…' : 'Call me again with my corrections'}
          </button>
          {!view.canStart && view.refusalText ? (
            <p className="mt-2 text-[12.5px] leading-[1.5]" style={{ color: C.body }}>
              {view.refusalText}
            </p>
          ) : null}
        </>
      )}
      {error ? (
        <p className="mt-2 text-[13px]" style={{ color: C.coralDeep }}>
          {error}
        </p>
      ) : null}

      {view.calls.length > 0 ? (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <span className="text-[12.5px] font-semibold" style={{ color: C.body }}>
            Transcript:
          </span>
          {tab(rootCallId, 'Original call')}
          {view.calls.map((call) => tab(call.id, `Coached ${call.attempt} · ${coachedCallStatusText(call)}`))}
        </div>
      ) : null}
    </div>
  );
}
