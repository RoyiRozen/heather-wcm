/**
 * /try: the tester workflow (FEATURE_TESTER_WORKFLOW). Public, no login.
 *
 * A tester opens an invite link, enters a name and a mobile number, and plays
 * one made-up ED patient (a case they pick) through two real Heather calls: the
 * teach-back at discharge, then the check-in "two days later". A few taps of
 * feedback follow each call, then transcript grading and closing questions.
 *
 * The server owns the stage; this page owns only what was dismissed on this
 * device (kept in localStorage so a reload resumes in the same place).
 */
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertToasts, AlertsSummary } from '../components/tester/Alerts';
import { CompanionButton, CompanionSheet } from '../components/tester/CallCompanion';
import { CallScreen, InterludeScreen, RedoCallLink } from '../components/tester/CallScreen';
import { CasePicker, useTesterCaseOptions } from '../components/tester/CasePicker';
import { AboutYouScreen, CaseScreen, WelcomeScreen } from '../components/tester/Intro';
import { PapersPanel } from '../components/tester/Papers';
import { PastRuns, testedCaseKeys, useTesterRuns } from '../components/tester/PastRuns';
import { QuestionFlow } from '../components/tester/QuestionFlow';
import { TranscriptReview } from '../components/tester/TranscriptReview';
import { C } from '../components/tester/palette';
import { BottomSheet, Card, ErrorNote, Eyebrow, GhostButton, Lead, PrimaryButton, ScreenMotion, TesterShell, Title } from '../components/tester/ui';
import { TesterApiError, readCallNotes, readLocalProgress, testerApi, writeCallNotes, writeLocalProgress } from '../lib/tester/api';
import {
  CALL_NOTES_KEY,
  EMPTY_LOCAL_PROGRESS,
  displayedScreen,
  inviteCodeFromSearch,
  nextViewing,
  previousScreen,
  progressForScreen,
  screenForSession,
  type TesterLocalProgress,
  type TesterScreen,
} from '../lib/tester/flow';
import type { TesterAnswers, TesterCallStep, TesterRunSummary, TesterSessionView } from '../lib/tester/types';

type Phase = 'loading' | 'welcome' | 'about' | 'app';

const DRAFT_DELAY_MS = 700;

function DoneScreen({
  session,
  onRestart,
  restartBusy,
  restartError,
  restartCaseKey,
  onRestartCaseKey,
  runs,
}: {
  runs: TesterRunSummary[] | null;
  session: TesterSessionView;
  onRestart: () => void;
  restartBusy: boolean;
  restartError: string;
  restartCaseKey: string | null;
  onRestartCaseKey: (caseKey: string) => void;
}) {
  const reduce = useReducedMotion();
  const caseOptions = useTesterCaseOptions();
  const grades = (session.steps.teach_back.review?.turnAnnotations.length ?? 0) + (session.steps.follow_up.review?.turnAnnotations.length ?? 0);
  return (
    <div className="flex flex-1 flex-col items-center justify-center text-center">
      <motion.div
        className="flex h-[104px] w-[104px] items-center justify-center rounded-full"
        style={{ background: `linear-gradient(135deg, ${C.sage}, #6FAE93)`, boxShadow: '0 18px 40px -16px rgba(78,140,115,0.7)' }}
        initial={reduce ? { opacity: 0 } : { scale: 0.4, opacity: 0 }}
        animate={{ scale: 1, opacity: 1 }}
        transition={{ type: 'spring', stiffness: 240, damping: 16 }}
      >
        <svg width="52" height="52" viewBox="0 0 24 24" fill="none" stroke="#FFFFFF" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <motion.path d="M5 12.5l4.5 4.5L19 7.5" initial={{ pathLength: 0 }} animate={{ pathLength: 1 }} transition={{ duration: 0.5, delay: 0.25 }} />
        </svg>
      </motion.div>
      <motion.div initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.45, delay: 0.3 }}>
        <div className="mt-6">
          <Eyebrow color={C.sage}>All done</Eyebrow>
        </div>
        <Title>Thank you, {session.firstName}</Title>
        <Lead>
          Your two calls and your answers went straight to the MedComm team. They shape what Heather says to real patients, so this genuinely matters.
        </Lead>
        <Card className="mt-6 text-left">
          <div className="grid grid-cols-3 gap-2 text-center">
            {[
              { value: '2', label: 'calls' },
              { value: String(grades), label: grades === 1 ? 'line graded' : 'lines graded' },
              { value: '100%', label: 'complete' },
            ].map((stat) => (
              <div key={stat.label}>
                <div className="text-[22px] font-semibold" style={{ color: C.skyDeep }}>
                  {stat.value}
                </div>
                <div className="text-[12px]" style={{ color: C.muted }}>
                  {stat.label}
                </div>
              </div>
            ))}
          </div>
        </Card>
        {caseOptions ? (
          <Card className="mt-6 text-left">
            <div className="mb-2.5 text-[14px] font-semibold" style={{ color: C.ink }}>
              Try another patient?
            </div>
            <CasePicker options={caseOptions} value={restartCaseKey ?? session.case.key} onChange={onRestartCaseKey} tested={testedCaseKeys(runs)} />
          </Card>
        ) : null}
        <PastRuns runs={runs} />
        <div className="mt-6">
          <PrimaryButton onClick={onRestart} busy={restartBusy}>
            Start a new run
          </PrimaryButton>
          <ErrorNote>{restartError}</ErrorNote>
        </div>
        <div className="mt-4 text-[13px] leading-[1.6]" style={{ color: C.muted }}>
          A new run is a fresh patient with both calls again, on the same number. This run stays saved. Or close this page: Heather will
          not call again unless you start a new run.
        </div>
      </motion.div>
    </div>
  );
}

function LoadingScreen() {
  return (
    <div className="flex flex-1 items-center justify-center" role="status" aria-label="Loading">
      <span className="inline-block h-8 w-8 animate-spin rounded-full border-[3px] border-[#4E7BA6]/25 border-t-[#4E7BA6]" />
    </div>
  );
}

export default function TesterPage() {
  const code = useMemo(() => inviteCodeFromSearch(window.location.search), []);
  const [phase, setPhase] = useState<Phase>('loading');
  const [closedMessage, setClosedMessage] = useState('');
  const [session, setSession] = useState<TesterSessionView | null>(null);
  const [local, setLocal] = useState<TesterLocalProgress>(EMPTY_LOCAL_PROGRESS);
  const [papersOpen, setPapersOpen] = useState(false);
  const draftTimer = useRef<number | null>(null);
  /** An earlier screen the tester stepped back to (null = where the session really is). */
  const [viewing, setViewing] = useState<TesterScreen | null>(null);
  /** Set by the question flow: steps back one question, or answers false on the first. */
  const questionBack = useRef<(() => boolean) | null>(null);
  /** The newest answers per question set, so they survive stepping back and returning before a reload. */
  const latestAnswers = useRef<Record<string, TesterAnswers>>({});
  const [restartOpen, setRestartOpen] = useState(false);
  /** The case the next run plays (Dec 2, 2026); null = the same case. */
  const [restartCaseKey, setRestartCaseKey] = useState<string | null>(null);
  const restartCaseOptions = useTesterCaseOptions(code);
  const [restartBusy, setRestartBusy] = useState(false);
  const [restartError, setRestartError] = useState('');
  /** Dec 7, 2026: the "Transcript & notes" sheet and the notes typed per call. */
  const [companion, setCompanion] = useState<{ steps: TesterCallStep[]; step: TesterCallStep } | null>(null);
  const [callNotes, setCallNotes] = useState<Record<TesterCallStep, string>>({ teach_back: '', follow_up: '' });
  const callNotesRef = useRef(callNotes);
  callNotesRef.current = callNotes;
  const notesTimer = useRef<number | null>(null);
  /** Dec 7, 2026: this tester's runs, for "Your runs" and the picker's "Tested" marks. */
  const runs = useTesterRuns(session?.id ?? null, session?.stage ?? null);

  // A run's notes: this device's copy first (typed during the call), else what was already sent.
  const sessionId = session?.id ?? null;
  useEffect(() => {
    if (!session) return;
    const initial = (step: TesterCallStep): string => {
      const sent = session.steps[step].review?.answers?.[CALL_NOTES_KEY];
      return readCallNotes(session.id, step) ?? (typeof sent === 'string' ? sent : '');
    };
    setCallNotes({ teach_back: initial('teach_back'), follow_up: initial('follow_up') });
    // Only when the run changes: later session polls must not overwrite what is being typed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  // This page is shared by link only: keep it out of search results.
  useEffect(() => {
    const previousTitle = document.title;
    document.title = 'MedComm · Tester preview';
    const robots = document.createElement('meta');
    robots.name = 'robots';
    robots.content = 'noindex, nofollow';
    document.head.appendChild(robots);
    return () => {
      document.title = previousTitle;
      robots.remove();
    };
  }, []);

  const adoptSession = useCallback((next: TesterSessionView) => {
    setSession((previous) => {
      if (!previous || previous.id !== next.id) setLocal(readLocalProgress(next.id, EMPTY_LOCAL_PROGRESS));
      return next;
    });
    setPhase('app');
  }, []);

  useEffect(() => {
    let cancelled = false;
    const boot = async () => {
      if (testerApi.hasToken()) {
        try {
          const existing = await testerApi.session();
          if (cancelled) return;
          adoptSession(existing);
          // Dec 7, 2026: a run with no call yet opens on the case screen, where the patient can still be picked.
          if (existing.stage === 'case' && !existing.steps.teach_back.current) setViewing('case');
          return;
        } catch (caught) {
          if (caught instanceof TesterApiError && (caught.status === 401 || caught.status === 404)) testerApi.forget();
          else if (!cancelled) {
            setClosedMessage(caught instanceof Error ? caught.message : 'Something went wrong. Please reload the page.');
            setPhase('welcome');
            return;
          }
        }
      }
      try {
        const config = await testerApi.config(code);
        if (cancelled) return;
        if (!config.codeOk) setClosedMessage('This link needs a valid invite code. Please use the link you were sent.');
      } catch (caught) {
        if (cancelled) return;
        setClosedMessage(
          caught instanceof TesterApiError && caught.status === 404
            ? 'Testing is not open right now. Thank you for your interest.'
            : caught instanceof Error
              ? caught.message
              : 'Something went wrong. Please reload the page.'
        );
      }
      if (!cancelled) setPhase('welcome');
    };
    void boot();
    return () => {
      cancelled = true;
    };
  }, [adoptSession, code]);

  const updateLocal = useCallback(
    (patch: Partial<TesterLocalProgress>) => {
      setLocal((previous) => {
        const next = { ...previous, ...patch };
        if (session) writeLocalProgress(session.id, next);
        return next;
      });
    },
    [session]
  );

  // Where the session really is, and the (possibly earlier) screen being shown.
  const natural = session ? screenForSession(session, local) : null;
  const screen = natural ? displayedScreen(natural, viewing) : null;
  const lookingBack = Boolean(natural && screen && screen !== natural);
  const screenKey = phase === 'app' ? (screen ?? 'case') : phase;

  // Once the session reaches a screen the tester had stepped back to, there is nothing left to look back at.
  useEffect(() => {
    if (viewing && natural && displayedScreen(natural, viewing) === natural) setViewing(null);
  }, [viewing, natural]);

  useEffect(() => {
    window.scrollTo({ top: 0 });
  }, [screenKey]);

  useEffect(
    () => () => {
      if (draftTimer.current) window.clearTimeout(draftTimer.current);
    },
    []
  );

  /** Move on from the shown screen: to the next earlier screen, or back to where the session is. */
  const forward = useCallback(() => {
    if (natural && screen) setViewing(nextViewing(screen, natural));
  }, [natural, screen]);

  /** Save a draft a moment after the last change; a failed draft is not shown. */
  const draft = useCallback((save: () => Promise<unknown>) => {
    if (draftTimer.current) window.clearTimeout(draftTimer.current);
    draftTimer.current = window.setTimeout(() => {
      void save().catch(() => undefined);
    }, DRAFT_DELAY_MS);
  }, []);

  const cancelDraft = () => {
    if (draftTimer.current) window.clearTimeout(draftTimer.current);
  };

  /** The answers to send for a call: the newest ones on this device, plus the call's notes. */
  const withCallNotes = (step: TesterCallStep, answers: TesterAnswers): TesterAnswers => {
    const notes = callNotesRef.current[step].trim();
    const { [CALL_NOTES_KEY]: _previous, ...rest } = answers;
    return notes ? { ...rest, [CALL_NOTES_KEY]: notes } : rest;
  };

  /** Notes typed in the sheet: kept on this device, and saved with the call's answers once the call has ended. */
  const updateCallNotes = useCallback(
    (step: TesterCallStep, text: string) => {
      setCallNotes((previous) => ({ ...previous, [step]: text }));
      callNotesRef.current = { ...callNotesRef.current, [step]: text };
      if (!session) return;
      writeCallNotes(session.id, step, text);
      const review = session.steps[step].review;
      if (!review) return;
      if (notesTimer.current) window.clearTimeout(notesTimer.current);
      notesTimer.current = window.setTimeout(() => {
        const base = latestAnswers.current[review.id] ?? review.answers;
        void testerApi.saveFeedback(review.id, withCallNotes(step, base), false).catch(() => undefined);
      }, DRAFT_DELAY_MS);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [session]
  );

  /** "Start a new run": a fresh patient and both calls again. The finished run stays saved on the server. */
  const startOver = async () => {
    if (restartBusy) return;
    cancelDraft();
    setRestartBusy(true);
    setRestartError('');
    try {
      const fresh = await testerApi.restart(restartCaseKey ?? undefined);
      latestAnswers.current = {};
      questionBack.current = null;
      setViewing(null);
      setPapersOpen(false);
      setRestartOpen(false);
      setRestartCaseKey(null);
      adoptSession(fresh);
    } catch (caught) {
      setRestartError(caught instanceof Error ? caught.message : 'Something went wrong. Please try again.');
    } finally {
      setRestartBusy(false);
    }
  };

  const openRestart = () => {
    setRestartError('');
    setRestartOpen(true);
  };

  const callScreen = (step: TesterCallStep) => {
    if (!session) return null;
    // Stepped back to a call that is already finished: no new call is needed to
    // move on, and a redo is offered only while its answers are not sent yet.
    const finished = lookingBack && session.steps[step].review !== null;
    const redoStage = step === 'teach_back' ? 'feedback1' : 'feedback2';
    return (
      <CallScreen
        session={session}
        step={step}
        onSession={adoptSession}
        done={finished ? { onContinue: forward, canRedo: session.stage === redoStage } : undefined}
        companion={
          <CompanionButton
            live={session.steps[step].current?.status === 'in_progress'}
            onClick={() => setCompanion({ steps: [step], step })}
          />
        }
      />
    );
  };

  const questionScreen = (step: TesterCallStep) => {
    if (!session) return null;
    const stepView = session.steps[step];
    const review = stepView.review;
    if (!review) return callScreen(step);
    return (
      <QuestionFlow
        key={review.id}
        eyebrow={step === 'teach_back' ? 'About call 1' : 'About call 2'}
        questions={stepView.questions}
        initialAnswers={latestAnswers.current[review.id] ?? review.answers}
        backRef={questionBack}
        questionNote={(questionId) => (questionId === 'expected_tier' ? <AlertsSummary alerts={review.alerts} /> : null)}
        onDraft={(answers: TesterAnswers) => {
          latestAnswers.current[review.id] = answers;
          draft(() => testerApi.saveFeedback(review.id, withCallNotes(step, answers), false));
        }}
        onSubmit={async (answers) => {
          cancelDraft();
          if (notesTimer.current) window.clearTimeout(notesTimer.current);
          latestAnswers.current[review.id] = answers;
          adoptSession(await testerApi.saveFeedback(review.id, withCallNotes(step, answers), true));
          forward();
        }}
        headerSlot={<CompanionButton onClick={() => setCompanion({ steps: [step], step })} />}
        topSlot={
          review.feedbackStatus === 'complete' ? undefined : (
            <RedoCallLink
              attemptsLeft={stepView.attemptsLeft}
              onRedo={() => {
                cancelDraft();
                void testerApi
                  .startCall(step)
                  .then(adoptSession)
                  .catch((caught) => {
                    if (caught instanceof TesterApiError && caught.session) adoptSession(caught.session);
                  });
              }}
            />
          )
        }
      />
    );
  };

  const renderApp = () => {
    if (!session || !screen) return <LoadingScreen />;
    switch (screen) {
      case 'case':
        return (
          <CaseScreen
            session={session}
            onSession={adoptSession}
            onReady={() => {
              updateLocal({ readCase: true });
              forward();
            }}
          />
        );
      case 'call1':
        return callScreen('teach_back');
      case 'questions1':
        return questionScreen('teach_back');
      case 'review1':
        return (
          <TranscriptReview
            key="review1"
            session={session}
            step="teach_back"
            onContinue={() => {
              updateLocal({ reviewedCall1: true });
              forward();
            }}
          />
        );
      case 'interlude':
        return (
          <InterludeScreen
            session={session}
            onContinue={() => {
              updateLocal({ sawInterlude: true });
              forward();
            }}
          />
        );
      case 'call2':
        return callScreen('follow_up');
      case 'questions2':
        return questionScreen('follow_up');
      case 'review2':
        return (
          <TranscriptReview
            key="review2"
            session={session}
            step="follow_up"
            onContinue={() => {
              updateLocal({ reviewedCall2: true });
              forward();
            }}
          />
        );
      case 'final':
        return (
          <QuestionFlow
            key="final"
            eyebrow="Last few questions"
            questions={session.finalQuestions}
            initialAnswers={latestAnswers.current.final ?? session.finalAnswers}
            backRef={questionBack}
            headerSlot={<CompanionButton onClick={() => setCompanion({ steps: ['teach_back', 'follow_up'], step: 'teach_back' })} />}
            onDraft={(answers: TesterAnswers) => {
              latestAnswers.current.final = answers;
              draft(() => testerApi.saveFinal(answers, false));
            }}
            onSubmit={async (answers) => {
              cancelDraft();
              adoptSession(await testerApi.saveFinal(answers, true));
            }}
            submitLabel="Finish"
          />
        );
      case 'done':
        return (
          <DoneScreen
            session={session}
            onRestart={() => void startOver()}
            restartBusy={restartBusy}
            restartError={restartError}
            restartCaseKey={restartCaseKey}
            onRestartCaseKey={setRestartCaseKey}
            runs={runs}
          />
        );
      default:
        return <LoadingScreen />;
    }
  };

  // Back: a question first steps to the one before it; otherwise the screen before this one.
  // Not while the phone is ringing or the call is live (there is nothing to go back to mid-call).
  const callStep: TesterCallStep | null = screen === 'call1' ? 'teach_back' : screen === 'call2' ? 'follow_up' : null;
  const callInFlight = Boolean(session && callStep && session.steps[callStep].current?.status === 'in_progress');
  const canGoBack = phase === 'about' || (phase === 'app' && screen !== null && previousScreen(screen) !== null && !callInFlight);
  const goBack = () => {
    if (phase === 'about') {
      setPhase('welcome');
      return;
    }
    if (questionBack.current?.()) return;
    const previous = screen ? previousScreen(screen) : null;
    if (previous) setViewing(previous);
  };

  const showPapersButton = phase === 'app' && session && screen !== 'case' && screen !== 'done';
  // Start over from anywhere after the case, except while a phone is ringing or a call is live.
  const anyCallInFlight = Boolean(
    session && (['teach_back', 'follow_up'] as const).some((step) => session.steps[step].current?.status === 'in_progress')
  );
  const showRestart = phase === 'app' && session && screen !== null && screen !== 'case' && screen !== 'done' && !anyCallInFlight;

  return (
    <TesterShell
      progress={phase === 'app' && screen ? progressForScreen(screen) : null}
      onOpenPapers={showPapersButton ? () => setPapersOpen(true) : undefined}
      onBack={canGoBack ? goBack : undefined}
      onRestart={showRestart ? openRestart : undefined}
      lockHeight={phase === 'app' && (screen === 'review1' || screen === 'review2')}
    >
      <AnimatePresence mode="wait" initial={false}>
        <ScreenMotion key={screenKey} screenKey={screenKey}>
          {phase === 'loading' ? <LoadingScreen /> : null}
          {phase === 'welcome' ? <WelcomeScreen onStart={() => setPhase('about')} closedMessage={closedMessage || undefined} /> : null}
          {phase === 'about' ? <AboutYouScreen code={code} onDone={adoptSession} /> : null}
          {phase === 'app' ? renderApp() : null}
        </ScreenMotion>
      </AnimatePresence>

      {phase === 'app' ? <AlertToasts session={session} /> : null}

      <BottomSheet open={restartOpen} onClose={() => setRestartOpen(false)} title="Start over?">
        <p className="text-[14.5px] leading-[1.6]" style={{ color: C.body }}>
          You get a fresh patient and do both calls again from the start, on the same number. Everything you already sent stays saved.
        </p>
        {restartCaseOptions && session && restartOpen ? (
          <div className="mt-4">
            <CasePicker options={restartCaseOptions} value={restartCaseKey ?? session.case.key} onChange={setRestartCaseKey} tested={testedCaseKeys(runs)} />
          </div>
        ) : null}
        {restartOpen ? <PastRuns runs={runs} /> : null}
        <ErrorNote>{restartError}</ErrorNote>
        <div className="mt-5 flex flex-col gap-2.5">
          <PrimaryButton onClick={() => void startOver()} busy={restartBusy}>
            Start over
          </PrimaryButton>
          <GhostButton onClick={() => setRestartOpen(false)}>Keep going</GhostButton>
        </div>
      </BottomSheet>

      {session && companion ? (
        <CompanionSheet
          open
          onClose={() => setCompanion(null)}
          session={session}
          steps={companion.steps}
          initialStep={companion.step}
          notes={callNotes}
          onNotes={updateCallNotes}
        />
      ) : null}

      {session ? (
        <BottomSheet open={papersOpen} onClose={() => setPapersOpen(false)} title="Your discharge papers" tall>
          <PapersPanel testerCase={session.case} />
        </BottomSheet>
      ) : null}
    </TesterShell>
  );
}
