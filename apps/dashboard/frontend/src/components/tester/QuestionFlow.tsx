/**
 * Tester workflow (/try): one question per screen. Tap an answer, pick several,
 * rate 1 to 5, or type. Answers are saved as a draft as the tester goes and
 * sent as complete on the last screen.
 *
 * Dec 7, 2026: every tap question has an optional note box under it (a fixed
 * answer like "Fine" can read wrong on its own), so picking an answer no longer
 * jumps to the next question: the tester presses Next.
 */
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { useEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import { firstOpenQuestionIndex, isAnswered, noteKey, pruneHiddenAnswers, questionTakesNote, visibleQuestions } from '../../lib/tester/flow';
import type { TesterAnswers, TesterAnswerValue, TesterQuestion } from '../../lib/tester/types';
import { C } from './palette';
import { ErrorNote, Eyebrow, GhostButton, PrimaryButton } from './ui';

const AUTO_ADVANCE_MS = 260;
const NOTE_MAX_CHARS = 1000;

function ChoiceButton({ selected, label, onClick, multi }: { selected: boolean; label: string; onClick: () => void; multi?: boolean }) {
  return (
    <motion.button
      type="button"
      onClick={onClick}
      aria-pressed={selected}
      whileTap={{ scale: 0.98 }}
      className="flex min-h-[56px] w-full items-center justify-between gap-3 rounded-2xl px-4 py-3 text-left text-[15.5px] font-medium transition-colors"
      style={{
        background: selected ? C.skyTint : '#FFFFFF',
        color: selected ? '#2F5E8C' : C.ink,
        boxShadow: selected ? `inset 0 0 0 2px ${C.skyDeep}` : '0 1px 2px rgba(31,42,55,0.05), inset 0 0 0 1px #E3E8EF',
      }}
    >
      <span>{label}</span>
      <span
        className={`flex h-6 w-6 shrink-0 items-center justify-center ${multi ? 'rounded-md' : 'rounded-full'}`}
        style={{ background: selected ? C.skyDeep : 'transparent', boxShadow: selected ? 'none' : 'inset 0 0 0 1.5px #C5CFDB' }}
      >
        {selected ? (
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#FFFFFF" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d="M5 12.5l4.5 4.5L19 7.5" />
          </svg>
        ) : null}
      </span>
    </motion.button>
  );
}

const RATING_WORDS = ['Poor', 'Weak', 'Okay', 'Good', 'Excellent'];

function Rating({ value, onChange }: { value: number | undefined; onChange: (value: number) => void }) {
  return (
    <div>
      <div className="flex justify-between gap-2" role="radiogroup" aria-label="Rating from 1 to 5">
        {[1, 2, 3, 4, 5].map((n) => {
          const filled = value !== undefined && n <= value;
          return (
            <motion.button
              key={n}
              type="button"
              role="radio"
              aria-checked={value === n}
              aria-label={`${n}: ${RATING_WORDS[n - 1]}`}
              onClick={() => onChange(n)}
              whileTap={{ scale: 0.88 }}
              animate={{ scale: value === n ? 1.1 : 1 }}
              transition={{ type: 'spring', stiffness: 420, damping: 18 }}
              className="flex h-[58px] flex-1 items-center justify-center rounded-2xl"
              style={{
                background: filled ? C.coralTint : '#FFFFFF',
                boxShadow: filled ? `inset 0 0 0 2px ${C.coral}` : '0 1px 2px rgba(31,42,55,0.05), inset 0 0 0 1px #E3E8EF',
              }}
            >
              <svg width="28" height="28" viewBox="0 0 24 24" fill={filled ? C.coral : 'none'} stroke={filled ? C.coralDeep : '#B8C2CE'} strokeWidth="1.7" strokeLinejoin="round" aria-hidden>
                <path d="M12 3.2l2.7 5.6 6.1.8-4.5 4.3 1.1 6.1L12 17.1 6.6 20l1.1-6.1-4.5-4.3 6.1-.8z" />
              </svg>
            </motion.button>
          );
        })}
      </div>
      <div className="mt-2.5 h-5 text-center text-[14px] font-medium" style={{ color: C.coralDeep }}>
        {value ? RATING_WORDS[value - 1] : ''}
      </div>
    </div>
  );
}

export function QuestionFlow({
  eyebrow,
  questions,
  initialAnswers,
  onDraft,
  onSubmit,
  submitLabel = 'Send my answers',
  topSlot,
  backRef,
  questionNote,
  headerSlot,
}: {
  eyebrow: string;
  questions: TesterQuestion[];
  initialAnswers: TesterAnswers;
  /** Save what is answered so far (best effort; a failure is ignored). */
  onDraft?: (answers: TesterAnswers) => void | Promise<unknown>;
  onSubmit: (answers: TesterAnswers) => Promise<void>;
  submitLabel?: string;
  /** Shown above the first question only (for example, the redo link). */
  topSlot?: ReactNode;
  /**
   * The page's back arrow asks this first: it steps to the previous question
   * and answers true, or answers false on the first question (the page then
   * goes back a screen).
   */
  backRef?: MutableRefObject<(() => boolean) | null>;
  /** Extra context shown under one question (for example, the alerts Heather raised). */
  questionNote?: (questionId: string) => ReactNode;
  /** Shown above every question (for example, the transcript and notes button). */
  headerSlot?: ReactNode;
}) {
  const reduce = useReducedMotion();
  const [answers, setAnswers] = useState<TesterAnswers>(() => pruneHiddenAnswers(questions, initialAnswers));
  const [index, setIndex] = useState(() => firstOpenQuestionIndex(questions, pruneHiddenAnswers(questions, initialAnswers)));
  const [direction, setDirection] = useState(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const advanceTimer = useRef<number | null>(null);

  const shown = useMemo(() => visibleQuestions(questions, answers), [questions, answers]);
  const safeIndex = Math.min(index, shown.length - 1);
  const question = shown[safeIndex];
  const isLast = safeIndex === shown.length - 1;
  const value = question ? answers[question.id] : undefined;
  const answered = isAnswered(value);
  const canContinue = Boolean(question) && (answered || Boolean(question?.optional));

  useEffect(() => () => {
    if (advanceTimer.current) window.clearTimeout(advanceTimer.current);
  }, []);

  const go = (nextIndex: number, nextAnswers: TesterAnswers = answers) => {
    const nextShown = visibleQuestions(questions, nextAnswers);
    const clamped = Math.max(0, Math.min(nextIndex, nextShown.length - 1));
    setDirection(clamped >= safeIndex ? 1 : -1);
    setIndex(clamped);
    setError('');
  };

  const setNote = (text: string) => {
    if (!question) return;
    const updated = pruneHiddenAnswers(questions, { ...answers, [noteKey(question.id)]: text });
    setAnswers(updated);
    void Promise.resolve(onDraft?.(updated)).catch(() => undefined);
  };

  const setAnswer = (next: TesterAnswerValue, autoAdvance: boolean) => {
    if (!question) return;
    const updated = pruneHiddenAnswers(questions, { ...answers, [question.id]: next });
    setAnswers(updated);
    void Promise.resolve(onDraft?.(updated)).catch(() => undefined);
    if (autoAdvance) {
      const nextShown = visibleQuestions(questions, updated);
      const position = nextShown.findIndex((candidate) => candidate.id === question.id);
      if (position >= 0 && position < nextShown.length - 1) {
        if (advanceTimer.current) window.clearTimeout(advanceTimer.current);
        advanceTimer.current = window.setTimeout(() => go(position + 1, updated), AUTO_ADVANCE_MS);
      }
    }
  };

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await onSubmit(pruneHiddenAnswers(questions, answers));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Something went wrong. Please try again.');
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!backRef) return undefined;
    backRef.current = () => {
      if (safeIndex <= 0) return false;
      go(safeIndex - 1);
      return true;
    };
    return () => {
      backRef.current = null;
    };
  });

  if (!question) return null;

  const offset = reduce ? 0 : 36 * direction;

  return (
    <div className="flex flex-1 flex-col">
      <div className="flex items-center justify-between">
        <Eyebrow>{eyebrow}</Eyebrow>
        <div className="text-[12.5px] font-medium tabular-nums" style={{ color: C.muted }}>
          {safeIndex + 1} of {shown.length}
        </div>
      </div>
      <div className="mt-2.5 flex gap-1.5" aria-hidden>
        {shown.map((item, position) => (
          <motion.div
            key={item.id}
            className="h-1.5 flex-1 rounded-full"
            initial={false}
            animate={{ backgroundColor: position < safeIndex ? C.sage : position === safeIndex ? C.coral : 'rgba(78,123,166,0.18)' }}
            transition={{ duration: 0.3 }}
          />
        ))}
      </div>

      {headerSlot ? <div className="mt-4">{headerSlot}</div> : null}
      {safeIndex === 0 && topSlot ? <div className="mt-4">{topSlot}</div> : null}

      <div className="relative mt-6 flex-1">
        <AnimatePresence mode="wait" initial={false} custom={direction}>
          <motion.div
            key={question.id}
            initial={{ opacity: 0, x: offset }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: -offset }}
            transition={{ duration: reduce ? 0.12 : 0.26, ease: [0.22, 0.8, 0.26, 1] }}
          >
            <h2 className="text-[22px] font-semibold leading-[1.28] tracking-[-0.01em]" style={{ color: C.ink }}>
              {question.title}
            </h2>
            {question.help ? (
              <p className="mt-1.5 text-[14px] leading-[1.5]" style={{ color: C.body }}>
                {question.help}
              </p>
            ) : null}
            {questionNote?.(question.id) ? <div className="mt-3">{questionNote(question.id)}</div> : null}

            <div className="mt-5">
              {question.kind === 'rating' ? (
                <Rating value={typeof value === 'number' ? value : undefined} onChange={(next) => setAnswer(next, false)} />
              ) : null}

              {question.kind === 'choice' ? (
                <div className="space-y-2.5">
                  {(question.options ?? []).map((option) => (
                    <ChoiceButton key={option.value} label={option.label} selected={value === option.value} onClick={() => setAnswer(option.value, false)} />
                  ))}
                </div>
              ) : null}

              {question.kind === 'multi' ? (
                <div className="space-y-2.5">
                  {(question.options ?? []).map((option) => {
                    const picked = Array.isArray(value) ? value : [];
                    const selected = picked.includes(option.value);
                    return (
                      <ChoiceButton
                        key={option.value}
                        multi
                        label={option.label}
                        selected={selected}
                        onClick={() => setAnswer(selected ? picked.filter((entry) => entry !== option.value) : [...picked, option.value], false)}
                      />
                    );
                  })}
                </div>
              ) : null}

              {question.kind === 'text' ? (
                <textarea
                  value={typeof value === 'string' ? value : ''}
                  onChange={(event) => setAnswer(event.target.value, false)}
                  placeholder={question.placeholder}
                  rows={question.id === 'email' ? 1 : 6}
                  inputMode={question.id === 'email' ? 'email' : 'text'}
                  autoCapitalize={question.id === 'email' ? 'none' : 'sentences'}
                  maxLength={2000}
                  className="w-full resize-none rounded-2xl border bg-white px-4 py-3.5 text-[16px] leading-[1.5] outline-none transition focus:border-[#4E7BA6] focus:shadow-[0_0_0_4px_rgba(167,207,242,0.45)]"
                  style={{ borderColor: '#E3E8EF', color: C.ink }}
                />
              ) : null}

              {questionTakesNote(question) ? (
                <label className="mt-4 block">
                  <span className="mb-1.5 block text-[12.5px] font-medium" style={{ color: C.body }}>
                    Add a note (optional)
                  </span>
                  <textarea
                    value={typeof answers[noteKey(question.id)] === 'string' ? (answers[noteKey(question.id)] as string) : ''}
                    onChange={(event) => setNote(event.target.value)}
                    placeholder="Anything the choices do not capture? For example: Fine, she was friendly but a little slow."
                    rows={3}
                    maxLength={NOTE_MAX_CHARS}
                    className="w-full resize-none rounded-2xl border bg-white px-4 py-3 text-[16px] leading-[1.5] outline-none transition focus:border-[#4E7BA6] focus:shadow-[0_0_0_4px_rgba(167,207,242,0.45)]"
                    style={{ borderColor: '#E3E8EF', color: C.ink }}
                  />
                </label>
              ) : null}
            </div>
          </motion.div>
        </AnimatePresence>
      </div>

      <ErrorNote>{error}</ErrorNote>

      <div className="mt-6 flex gap-3">
        {safeIndex > 0 ? (
          <GhostButton onClick={() => go(safeIndex - 1)} className="!h-[54px] !w-[92px] shrink-0" aria-label="Previous question">
            Back
          </GhostButton>
        ) : null}
        {isLast ? (
          <PrimaryButton onClick={() => void submit()} busy={busy} disabled={!canContinue}>
            {submitLabel}
          </PrimaryButton>
        ) : (
          <PrimaryButton onClick={() => go(safeIndex + 1)} disabled={!canContinue}>
            {question.optional && !answered ? 'Skip' : 'Next'}
          </PrimaryButton>
        )}
      </div>
    </div>
  );
}
