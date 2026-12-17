/**
 * Tester workflow (/try): one call. Explainer and Start, then "Heather is
 * calling you", then either the questions (the page moves on by itself when
 * the call ends) or a retry when the call was missed. Also the "two days
 * later" interlude shown before the second call.
 */
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { TesterApiError, testerApi } from '../../lib/tester/api';
import { formatUsPhone, isValidUsDigits, normalizeUsDigits, toE164 } from '../../lib/join-flow';
import { journeyState, maskedPhone, stepCopyFor } from '../../lib/tester/flow';
import type { TesterCallStep, TesterSessionView } from '../../lib/tester/types';
import { AlertsSummary } from './Alerts';
import { C } from './palette';
import { BottomSheet, Card, ErrorNote, Eyebrow, GhostButton, JourneyLine, Lead, PrimaryButton, Title } from './ui';

const POLL_MS = 3000;
/** After a missed call: how often to look for the tester calling Heather back. */
const CALLBACK_POLL_MS = 5000;

function PhoneGlyph({ size = 30 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1 1 .4 1.9.7 2.8a2 2 0 0 1-.5 2.1L8.1 9.9a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.8.7a2 2 0 0 1 1.7 2z" />
    </svg>
  );
}

/** The phone in the middle of the ringing screen: three rings and a wiggle, in CSS (tester-motion.css). */
function Ringing() {
  return (
    <div className="relative mx-auto flex h-[168px] w-[168px] items-center justify-center" aria-hidden>
      {['', 'tester-ring--2', 'tester-ring--3'].map((delay) => (
        <span
          key={delay || 'first'}
          className={`tester-ring absolute h-[96px] w-[96px] rounded-full ${delay}`}
          style={{ border: `2px solid ${C.coral}` }}
        />
      ))}
      <div
        className="tester-wiggle relative flex h-[96px] w-[96px] items-center justify-center rounded-full text-white"
        style={{ background: `linear-gradient(135deg, ${C.coral}, ${C.coralDeep})`, boxShadow: '0 16px 34px -14px rgba(210,85,63,0.75)' }}
      >
        <PhoneGlyph size={38} />
      </div>
    </div>
  );
}

/** A small sheet to change the number Heather dials. */
function PhoneEditSheet({
  open,
  onClose,
  onSession,
}: {
  open: boolean;
  onClose: () => void;
  onSession: (session: TesterSessionView) => void;
}) {
  const [digits, setDigits] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const valid = isValidUsDigits(digits);

  useEffect(() => {
    if (open) {
      setDigits('');
      setError('');
      setBusy(false);
    }
  }, [open]);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!valid || busy) return;
    setBusy(true);
    setError('');
    try {
      onSession(await testerApi.changePhone(toE164(digits)));
      onClose();
    } catch (caught) {
      setError(caught instanceof TesterApiError ? caught.message : 'The number could not be changed. Please try again.');
      setBusy(false);
    }
  };

  return (
    <BottomSheet open={open} onClose={onClose} title="Change the number to call">
      <form onSubmit={save} noValidate>
        <p className="text-[14px] leading-[1.55]" style={{ color: C.body }}>
          Heather will call this number for the rest of the test.
        </p>
        <label className="mt-4 block">
          <span className="mb-1.5 block text-[12.5px] font-medium" style={{ color: C.body }}>
            Mobile number (US)
          </span>
          <input
            className="h-[52px] w-full rounded-2xl border bg-white px-4 text-[16px] outline-none transition focus:border-[#4E7BA6] focus:shadow-[0_0_0_4px_rgba(167,207,242,0.45)]"
            style={{ borderColor: C.line, color: C.ink }}
            value={formatUsPhone(digits)}
            onChange={(event) => setDigits(normalizeUsDigits(event.target.value))}
            inputMode="tel"
            autoComplete="tel"
            placeholder="(212) 555-0123"
            enterKeyHint="done"
            autoFocus
          />
        </label>
        <ErrorNote>{error}</ErrorNote>
        <div className="mt-5">
          <PrimaryButton type="submit" busy={busy} disabled={!valid}>
            Save number
          </PrimaryButton>
        </div>
      </form>
    </BottomSheet>
  );
}

export function CallScreen({
  session,
  step,
  onSession,
  done,
  companion,
}: {
  session: TesterSessionView;
  step: TesterCallStep;
  onSession: (session: TesterSessionView) => void;
  /** Dec 7, 2026: the "Transcript & notes" button, shown once a call has been placed. */
  companion?: ReactNode;
  /**
   * Set when the tester stepped back to a call that is already finished:
   * moving on needs no new call, and a redo is offered only while the server
   * still allows one.
   */
  done?: { onContinue: () => void; canRedo: boolean };
}) {
  const copy = stepCopyFor(step, session.case.program);
  const stepView = session.steps[step];
  const current = stepView.current;
  const inFlight = current?.status === 'in_progress';
  const failed = current?.status === 'failed';
  const journey = journeyState(session.stage);

  const [starting, setStarting] = useState(false);
  const [error, setError] = useState('');
  const [waitingOnNotes, setWaitingOnNotes] = useState(false);
  const [editingPhone, setEditingPhone] = useState(false);
  const retryTimer = useRef<number | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (retryTimer.current) window.clearTimeout(retryTimer.current);
    };
  }, []);

  const start = useCallback(async () => {
    if (retryTimer.current) window.clearTimeout(retryTimer.current);
    setStarting(true);
    setError('');
    try {
      const next = await testerApi.startCall(step);
      if (!mounted.current) return;
      setWaitingOnNotes(false);
      onSession(next);
    } catch (caught) {
      if (!mounted.current) return;
      if (caught instanceof TesterApiError && caught.code === 'notes_pending') {
        // Heather's note from the first call is still being written: try again by itself.
        setWaitingOnNotes(true);
        retryTimer.current = window.setTimeout(() => void start(), Math.min(Math.max(caught.retryAfterMs ?? 5000, 3000), 8000));
        return;
      }
      setWaitingOnNotes(false);
      if (caught instanceof TesterApiError && caught.session) onSession(caught.session);
      setError(caught instanceof TesterApiError ? caught.message : 'The call could not be placed. Please try again.');
    } finally {
      if (mounted.current) setStarting(false);
    }
  }, [onSession, step]);

  // While the phone is ringing or the call is live, ask how it is going.
  const callId = inFlight ? current?.id : null;
  useEffect(() => {
    if (!callId) return undefined;
    let cancelled = false;
    const tick = async () => {
      try {
        const next = await testerApi.pollCall(callId);
        if (!cancelled) onSession(next);
      } catch {
        // A missed poll is fine; the next one catches up.
      }
    };
    const interval = window.setInterval(() => void tick(), POLL_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void tick();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [callId, onSession]);

  // Dec 1, 2026 (tester feedback): after a missed call, watch for the tester
  // calling Heather back; the server takes that call as this step's call and
  // the page moves on by itself.
  const watchForCallback = !done && failed && !inFlight;
  useEffect(() => {
    if (!watchForCallback) return undefined;
    let cancelled = false;
    const tick = async () => {
      try {
        const next = await testerApi.session();
        if (!cancelled) onSession(next);
      } catch {
        // A missed read is fine; the next one catches up.
      }
    };
    const interval = window.setInterval(() => void tick(), CALLBACK_POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [watchForCallback, onSession]);

  const [cancelling, setCancelling] = useState(false);
  const cancel = useCallback(async () => {
    if (!current?.id) return;
    setCancelling(true);
    setError('');
    try {
      const next = await testerApi.cancelCall(current.id);
      if (mounted.current) onSession(next);
    } catch {
      if (mounted.current) setError('The call could not be cancelled. Please try again.');
    } finally {
      if (mounted.current) setCancelling(false);
    }
  }, [current?.id, onSession]);

  const busy = starting || waitingOnNotes;

  return (
    <div className="flex flex-1 flex-col">
      <Card tone="soft" className="!px-3 !py-4">
        <JourneyLine first={journey.first} second={journey.second} fill={journey.fill} compact program={session.case.program} />
      </Card>

      <AnimatePresence mode="wait" initial={false}>
        {inFlight ? (
          <motion.div
            key="ringing"
            className="flex flex-1 flex-col"
            initial={{ opacity: 0, scale: 0.97 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.98 }}
            transition={{ duration: 0.3 }}
          >
            <div className="mt-8">
              <Ringing />
            </div>
            <div className="mt-4 text-center">
              <Title>Heather is calling you</Title>
              <Lead>
                Answer your phone at {maskedPhone(session.phoneLast4)}. When you hang up, this page moves on by itself.
              </Lead>
            </div>
            {companion ? <div className="mt-5">{companion}</div> : null}
            <Card className="mt-6">
              <div className="text-[12.5px] font-semibold uppercase tracking-[0.1em]" style={{ color: C.skyDeep }}>
                While you talk
              </div>
              <ul className="mt-2 space-y-2">
                {copy.tips.map((tip) => (
                  <li key={tip} className="flex gap-2.5 text-[13.5px] leading-[1.5]" style={{ color: C.body }}>
                    <span className="mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: C.coral }} />
                    {tip}
                  </li>
                ))}
              </ul>
            </Card>
            {current && current.alerts.length > 0 ? (
              <div className="mt-4">
                <AlertsSummary alerts={current.alerts} />
              </div>
            ) : null}
            <ErrorNote>{error}</ErrorNote>
            <div className="mt-auto pt-6">
              <GhostButton onClick={() => void cancel()} disabled={cancelling}>
                Can't answer? Cancel this call
              </GhostButton>
              <div className="mt-3 text-center text-[12.5px] leading-[1.5]" style={{ color: C.muted }}>
                Phone not ringing after a minute? Check that it is not on Do Not Disturb. Wrong number? Cancel the call, change the number and try
                again.
              </div>
            </div>
          </motion.div>
        ) : (
          <motion.div
            key="idle"
            className="flex flex-1 flex-col"
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            transition={{ duration: 0.28 }}
          >
            <div className="mt-6">
              <Eyebrow color={C.coralDeep}>{copy.where}</Eyebrow>
              <Title>{copy.title}</Title>
              <Lead>{copy.lead}</Lead>
            </div>

            <Card className="mt-5">
              <ul className="space-y-2.5">
                {copy.tips.map((tip) => (
                  <li key={tip} className="flex gap-2.5 text-[14px] leading-[1.5]" style={{ color: C.body }}>
                    <svg className="mt-[3px] shrink-0" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke={C.skyDeep} strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                      <path d="M5 12.5l4.5 4.5L19 7.5" />
                    </svg>
                    {tip}
                  </li>
                ))}
              </ul>
            </Card>

            {companion && current ? <div className="mt-4">{companion}</div> : null}

            {!done && failed && current?.problem ? (
              <ErrorNote>
                {current.problem} {stepView.attemptsLeft > 0 ? 'Ready to try again?' : 'You have used all the tries for this call.'} You can
                also call Heather back from your phone: this page will pick up that call.
              </ErrorNote>
            ) : null}
            <ErrorNote>{error}</ErrorNote>
            {waitingOnNotes ? (
              <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                className="mt-3 flex items-center gap-3 rounded-2xl px-4 py-3 text-[13.5px]"
                style={{ background: C.skyTint, color: '#2F5E8C' }}
              >
                <span className="inline-block h-4 w-4 shrink-0 animate-spin rounded-full border-2 border-[#4E7BA6]/30 border-t-[#4E7BA6]" />
                Heather is finishing her notes from your first call. She will ring in a moment.
              </motion.div>
            ) : null}

            <div className="mt-auto pt-6">
              {done ? (
                <div
                  className="mb-3 flex items-center justify-center gap-2 rounded-2xl px-4 py-2.5 text-[13.5px] font-medium"
                  style={{ background: C.sageTint, color: C.sage }}
                >
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                    <path d="M5 12.5l4.5 4.5L19 7.5" />
                  </svg>
                  You already finished this call.
                </div>
              ) : null}
              {!done || done.canRedo ? (
                <div className="mb-3 flex items-center justify-center gap-1.5 text-[13px]" style={{ color: C.body }}>
                  <span>
                    We will call <span className="font-semibold" style={{ color: C.ink }}>{maskedPhone(session.phoneLast4)}</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => setEditingPhone(true)}
                    aria-label="Change the number to call"
                    className="flex h-9 w-9 items-center justify-center rounded-full transition active:scale-[0.92]"
                    style={{ color: C.skyDeep, background: 'rgba(255,255,255,0.85)', boxShadow: 'inset 0 0 0 1px rgba(78,123,166,0.28)' }}
                  >
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                      <path d="M12 20h9" />
                      <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" />
                    </svg>
                  </button>
                </div>
              ) : null}
              {done ? (
                <div className="space-y-2.5">
                  <PrimaryButton onClick={done.onContinue}>Continue</PrimaryButton>
                  {done.canRedo && stepView.attemptsLeft > 0 ? (
                    <GhostButton onClick={() => void start()} disabled={busy}>
                      <PhoneGlyph size={17} />
                      Call me again
                    </GhostButton>
                  ) : null}
                </div>
              ) : (
                <PrimaryButton onClick={() => void start()} busy={busy} disabled={stepView.attemptsLeft <= 0}>
                  <PhoneGlyph size={19} />
                  {failed ? 'Call me again' : copy.cta}
                </PrimaryButton>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      <PhoneEditSheet open={editingPhone} onClose={() => setEditingPhone(false)} onSession={onSession} />
    </div>
  );
}

/** Before the second call: the journey line travels to node 2 and explains where we are. */
export function InterludeScreen({ session, onContinue }: { session: TesterSessionView; onContinue: () => void }) {
  const reduce = useReducedMotion();
  const [arrived, setArrived] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setArrived(true), reduce ? 0 : 450);
    return () => window.clearTimeout(timer);
  }, [reduce]);

  return (
    <div className="flex flex-1 flex-col">
      <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.4 }} className="mt-4 text-center">
        <Eyebrow color={C.coralDeep}>Two days later</Eyebrow>
        <Title>{session.firstName}, you are home now</Title>
      </motion.div>

      <Card className="mt-6">
        <JourneyLine first="done" second={arrived ? 'active' : 'locked'} fill={arrived ? 1 : 0.1} program={session.case.program} />
      </Card>

      <motion.div initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.45, delay: reduce ? 0 : 0.9 }}>
        <Card className="mt-4">
          <div className="text-[15px] font-semibold" style={{ color: C.ink }}>
            Where we are in the journey
          </div>
          <p className="mt-1.5 text-[14px] leading-[1.6]" style={{ color: C.body }}>
            {session.case.program === 'hf'
              ? 'The first call was the day you got home from the hospital. This next call comes two days later. Heather checks that you picked up your new medicines, how you are feeling and what your weight is.'
              : 'The teach-back happened before you left the emergency department. This next call comes two days after a patient gets home. Heather checks how you are feeling, whether you are taking your medicines the way your papers say, and whether your follow-up visits are on track.'}
          </p>
          <p className="mt-2 text-[14px] leading-[1.6]" style={{ color: C.body }}>
            It is the same patient and the same chart. She should remember what you covered in the first call.
          </p>
        </Card>
      </motion.div>

      <div className="mt-auto pt-6">
        <PrimaryButton onClick={onContinue}>Continue to call 2</PrimaryButton>
      </div>
    </div>
  );
}

/** Shown on the first question when a call may have ended too early. */
export function RedoCallLink({ attemptsLeft, onRedo }: { attemptsLeft: number; onRedo: () => void }) {
  if (attemptsLeft <= 0) return null;
  return (
    <GhostButton onClick={onRedo} className="!h-10 !text-[13px]">
      Call got cut off? Call me again
    </GhostButton>
  );
}
