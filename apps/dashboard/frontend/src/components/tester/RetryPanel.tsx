/**
 * /try "Try a different reply" (Dec 14, 2026, FEATURE_TESTER_REPLY_RETRY).
 *
 * Opened from a line of Heather's in the finished call's transcript. The tester
 * picks up to three chips (the ones that fit this kind of line), may add a
 * direction in their own words, or writes the reply themselves; then sees
 * Before / New try and says whether it is better. Nothing is ever sent or
 * spoken to anyone: each try is saved as feedback.
 */
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { TesterApiError, testerApi } from '../../lib/tester/api';
import {
  RETRY_DIRECTION_MAX,
  RETRY_OWN_MAX,
  VERDICT_LABELS,
  canSubmitRetry,
  chipsFor,
  retryErrorText,
  toggleChip,
  type TesterRetriesView,
  type TesterRetry,
  type TesterRetryLineKind,
  type TesterRetryVerdict,
} from '../../lib/tester/retry';
import { C } from './palette';

/** The small link under one of Heather's lines. */
export function RetryLink({ tries, onClick }: { tries: number; onClick: () => void }) {
  return (
    <div className="-mt-1 flex justify-start pl-11">
      <button
        type="button"
        onClick={onClick}
        className="flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[12.5px] font-semibold"
        style={{ color: C.skyDeep }}
      >
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d="M3 12a9 9 0 0 1 15.5-6.2L21 8M21 3v5h-5M21 12a9 9 0 0 1-15.5 6.2L3 16M3 21v-5h5" />
        </svg>
        Try a different reply
        {tries > 0 ? (
          <span className="rounded-full px-1.5 text-[11px]" style={{ background: C.skyTint, color: '#2F5E8C' }}>
            {tries} {tries === 1 ? 'try' : 'tries'}
          </span>
        ) : null}
      </button>
    </div>
  );
}

function Chip({ label, picked, disabled, onClick }: { label: string; picked: boolean; disabled: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-pressed={picked}
      disabled={disabled && !picked}
      onClick={onClick}
      className="flex h-9 items-center gap-1 rounded-full px-3.5 text-[13.5px] font-medium transition disabled:opacity-45"
      style={{
        background: picked ? C.skyTint : '#FFFFFF',
        color: picked ? '#2F5E8C' : C.ink,
        boxShadow: picked ? `inset 0 0 0 2px ${C.skyDeep}` : `inset 0 0 0 1px #C9D1DB`,
      }}
    >
      {picked ? <span aria-hidden>✓</span> : null}
      {label}
    </button>
  );
}

function LineBox({ label, text, tone }: { label: string; text: string; tone: 'before' | 'after' }) {
  return (
    <div
      className="rounded-2xl px-4 py-3"
      style={{ background: tone === 'before' ? '#F3F5F8' : '#FFFFFF', boxShadow: tone === 'after' ? `inset 0 0 0 2px ${C.sky}` : 'none' }}
    >
      <div className="text-[11.5px] font-semibold uppercase tracking-wide" style={{ color: C.muted }}>
        {label}
      </div>
      <p className="mt-1 whitespace-pre-wrap text-[15px] leading-[1.5]" style={{ color: C.ink }}>
        {text}
      </p>
    </div>
  );
}

function VerdictRow({
  callId,
  retry,
  onSaved,
}: {
  callId: string;
  retry: TesterRetry;
  onSaved: (retry: TesterRetry) => void;
}) {
  const [reason, setReason] = useState(retry.verdictReason ?? '');
  const [needReason, setNeedReason] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const save = async (verdict: TesterRetryVerdict) => {
    setBusy(true);
    setError('');
    try {
      onSaved(await testerApi.setRetryVerdict(callId, retry.id, verdict, reason.trim() || undefined));
      setNeedReason(false);
    } catch (err) {
      const code = err instanceof TesterApiError ? err.code : undefined;
      if (code === 'reason_required') setNeedReason(true);
      setError(retryErrorText(code, err instanceof TesterApiError ? err.status : 0));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <div className="text-[13.5px] font-semibold" style={{ color: C.ink }}>
        Is the new one better?
      </div>
      <div className="mt-2 flex flex-wrap gap-2">
        {(Object.keys(VERDICT_LABELS) as TesterRetryVerdict[]).map((verdict) => (
          <Chip key={verdict} label={VERDICT_LABELS[verdict]} picked={retry.verdict === verdict} disabled={busy} onClick={() => void save(verdict)} />
        ))}
      </div>
      {needReason || retry.safetyFlags.length > 0 ? (
        <input
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          maxLength={500}
          placeholder="Why? (a few words)"
          className="mt-2 h-10 w-full rounded-xl border bg-white px-3 text-[15px] outline-none focus:border-[#4E7BA6]"
          style={{ borderColor: C.line, color: C.ink }}
        />
      ) : null}
      {error ? (
        <p className="mt-2 text-[13px]" style={{ color: C.coralDeep }}>
          {error}
        </p>
      ) : null}
    </div>
  );
}

export function RetryPanel({
  callId,
  view,
  turnIdx,
  originalText,
  onClose,
  onCreated,
  onVerdict,
}: {
  callId: string;
  view: TesterRetriesView;
  turnIdx: number;
  originalText: string;
  onClose: () => void;
  onCreated: (retry: TesterRetry, remaining: number) => void;
  onVerdict: (retry: TesterRetry) => void;
}) {
  const kind: TesterRetryLineKind = view.lineKinds[String(turnIdx)] ?? 'teaching';
  const canGenerate = view.linesWithPrompt.includes(turnIdx);
  const [mode, setMode] = useState<'direction' | 'own'>(canGenerate ? 'direction' : 'own');
  const [chips, setChips] = useState<string[]>([]);
  const [direction, setDirection] = useState('');
  const [ownText, setOwnText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<TesterRetry | null>(null);
  const earlier = view.retries.filter((retry) => retry.turnIdx === turnIdx && retry.id !== result?.id);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  const ready = !busy && canSubmitRetry({ mode, chips, direction, ownText, remaining: view.remaining });

  const submit = async () => {
    if (!ready) return;
    setBusy(true);
    setError('');
    try {
      const body =
        mode === 'own'
          ? { turnIdx, mode, ownText: ownText.trim() }
          : { turnIdx, mode, chips, ...(direction.trim() ? { direction: direction.trim() } : {}) };
      const created = await testerApi.createRetry(callId, body);
      setResult(created.retry);
      onCreated(created.retry, created.remaining);
    } catch (err) {
      const status = err instanceof TesterApiError ? err.status : 0;
      const code = err instanceof TesterApiError ? err.code : undefined;
      setError(retryErrorText(code, status));
    } finally {
      setBusy(false);
    }
  };

  const again = () => {
    setResult(null);
    setError('');
  };

  return createPortal(
    <div
      className="cc-portal fixed inset-0 z-[70] flex items-end justify-center sm:items-center sm:p-6"
      style={{ background: 'rgba(31,42,55,0.45)', height: '100dvh', fontFamily: "'Poppins', Arial, sans-serif" }}
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-label="Try a different reply"
        className="relative flex max-h-[92%] w-full max-w-xl flex-col overflow-hidden rounded-t-[26px] bg-white sm:max-h-[86vh] sm:rounded-[22px]"
        style={{ boxShadow: 'var(--cc-shadow-lg)' }}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b px-5 py-3.5" style={{ borderColor: C.line }}>
          <div>
            <div className="text-[16px] font-semibold" style={{ color: C.ink }}>
              Try a different reply
            </div>
            <div className="text-[12.5px]" style={{ color: C.muted }}>
              {view.lineKindLabels[kind]} · {view.remaining} of {view.max} tries left on this call
            </div>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="h-9 w-9 rounded-full text-[20px]" style={{ color: C.body }}>
            ×
          </button>
        </div>

        <div className="flex flex-col gap-4 overflow-y-auto px-5 py-4">
          <p className="text-[12.5px] leading-[1.5]" style={{ color: C.muted }}>
            Practice only. Nothing here is sent to anyone; your tries are saved as feedback for the team.
          </p>
          <LineBox label="What Heather said" text={originalText} tone="before" />

          {result ? (
            <>
              <LineBox label={result.mode === 'own' ? 'Your version' : 'New try'} text={result.newText} tone="after" />
              {result.safetyNotes.length > 0 ? (
                <div className="rounded-2xl px-4 py-3 text-[13.5px] leading-[1.5]" style={{ background: C.sandTint, color: '#7A4F25' }}>
                  <div className="font-semibold">Check before you call it better</div>
                  <ul className="mt-1 list-disc pl-5">
                    {result.safetyNotes.map((note) => (
                      <li key={note}>{note}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
              <VerdictRow
                callId={callId}
                retry={result}
                onSaved={(saved) => {
                  setResult(saved);
                  onVerdict(saved);
                }}
              />
              <button
                type="button"
                onClick={again}
                disabled={view.remaining <= 0}
                className="h-11 rounded-full text-[14px] font-semibold disabled:opacity-45"
                style={{ color: C.skyDeep, boxShadow: 'inset 0 0 0 1px rgba(78,123,166,0.35)' }}
              >
                Try again
              </button>
            </>
          ) : (
            <>
              {mode === 'direction' ? (
                <>
                  <div>
                    <div className="text-[13.5px] font-semibold" style={{ color: C.ink }}>
                      What should change? <span style={{ color: C.muted, fontWeight: 400 }}>(up to 3)</span>
                    </div>
                    <div className="mt-2 flex flex-wrap gap-2">
                      {chipsFor(view, kind).map((chip) => (
                        <Chip
                          key={chip.id}
                          label={chip.label}
                          picked={chips.includes(chip.id)}
                          disabled={chips.length >= 3}
                          onClick={() => setChips((current) => toggleChip(current, chip.id))}
                        />
                      ))}
                    </div>
                  </div>
                  <div>
                    <div className="text-[13.5px] font-semibold" style={{ color: C.ink }}>
                      Anything else? <span style={{ color: C.muted, fontWeight: 400 }}>(optional)</span>
                    </div>
                    <textarea
                      value={direction}
                      onChange={(event) => setDirection(event.target.value)}
                      maxLength={RETRY_DIRECTION_MAX}
                      rows={2}
                      placeholder="For example: ask if the pain is there right now before telling me where to go."
                      className="mt-2 w-full resize-none rounded-2xl border bg-white px-4 py-2.5 text-[16px] leading-[1.5] outline-none focus:border-[#4E7BA6]"
                      style={{ borderColor: C.line, color: C.ink }}
                    />
                  </div>
                  <button type="button" onClick={() => setMode('own')} className="self-start text-[13.5px] font-semibold underline" style={{ color: C.skyDeep }}>
                    Write the reply myself instead
                  </button>
                </>
              ) : (
                <>
                  {!canGenerate ? (
                    <p className="text-[13px] leading-[1.5]" style={{ color: C.body }}>
                      Heather's instructions were not recorded for this line, so write the reply the way you think she should have said it.
                    </p>
                  ) : null}
                  <textarea
                    value={ownText}
                    onChange={(event) => setOwnText(event.target.value)}
                    maxLength={RETRY_OWN_MAX}
                    rows={4}
                    placeholder="What Heather should have said"
                    className="w-full resize-none rounded-2xl border bg-white px-4 py-3 text-[16px] leading-[1.5] outline-none focus:border-[#4E7BA6]"
                    style={{ borderColor: C.line, color: C.ink }}
                  />
                  {canGenerate ? (
                    <button type="button" onClick={() => setMode('direction')} className="self-start text-[13.5px] font-semibold underline" style={{ color: C.skyDeep }}>
                      Use chips instead
                    </button>
                  ) : null}
                </>
              )}
              <button
                type="button"
                onClick={() => void submit()}
                disabled={!ready}
                className="h-12 rounded-full text-[15px] font-semibold text-white transition active:scale-[0.985] disabled:opacity-45"
                style={{ background: C.skyDeep }}
              >
                {busy ? (mode === 'own' ? 'Saving…' : 'Heather is trying…') : mode === 'own' ? 'Save my version' : 'Try it'}
              </button>
              {view.remaining <= 0 ? (
                <p className="text-[13px]" style={{ color: C.body }}>
                  You have used all the tries for this call.
                </p>
              ) : null}
            </>
          )}
          {error ? (
            <p className="text-[13.5px]" style={{ color: C.coralDeep }}>
              {error}
            </p>
          ) : null}

          {earlier.length > 0 ? (
            <div className="border-t pt-3" style={{ borderColor: C.line }}>
              <div className="text-[13px] font-semibold" style={{ color: C.body }}>
                Earlier tries on this line
              </div>
              <ul className="mt-2 flex flex-col gap-2">
                {earlier.map((retry) => (
                  <li key={retry.id} className="rounded-xl px-3 py-2 text-[14px] leading-[1.5]" style={{ background: '#F7F9FB', color: C.ink }}>
                    {retry.newText}
                    {retry.verdict ? (
                      <span className="ml-2 rounded-full px-2 text-[11.5px] font-semibold" style={{ background: C.skyTint, color: '#2F5E8C' }}>
                        {VERDICT_LABELS[retry.verdict]}
                      </span>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      </div>
    </div>,
    document.body
  );
}
