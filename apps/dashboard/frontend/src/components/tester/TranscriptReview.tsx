/**
 * Tester workflow (/try): read one call and grade any line, right after that
 * call's questions. The transcript scrolls inside its own box; the page does
 * not move. Tapping a line opens a sheet with the Clinical Studio scale
 * (unsafe, missed, partial, good, exemplar) or a plain note. Grades save as
 * soon as they are picked. Grading is optional.
 */
import { useCallback, useEffect, useState } from 'react';
import { testerApi } from '../../lib/tester/api';
import { TESTER_SEVERITIES, severityMeta } from '../../lib/tester/flow';
import type {
  TesterAnnotation,
  TesterCallStep,
  TesterSessionView,
  TesterSeverity,
  TesterTranscriptTurn,
  TesterTranscriptView,
} from '../../lib/tester/types';
import { TranscriptBubble } from '../transcript/TranscriptBubble';
import { AlertsSummary } from './Alerts';
import { C } from './palette';
import { BottomSheet, Eyebrow, GhostButton, PrimaryButton, Title } from './ui';

/** One line, drawn the way the clinician dashboard draws it (Dec 7, 2026); tap to grade. */
function Bubble({
  turn,
  initials,
  annotation,
  onTap,
}: {
  turn: TesterTranscriptTurn;
  initials: string;
  annotation: TesterAnnotation | undefined;
  onTap: () => void;
}) {
  const heather = turn.role === 'assistant';
  const meta = annotation ? severityMeta(annotation.severity) : null;
  return (
    <TranscriptBubble
      role={turn.role}
      text={turn.text}
      patientInitials={initials}
      patientLabel="You"
      onClick={onTap}
      clickLabel={`${heather ? 'Heather' : 'You'}: ${turn.text}. Tap to grade.`}
      ring={meta?.color}
    >
      {meta ? (
        <span className="mt-1.5 flex flex-wrap items-center gap-1.5">
          <span className="rounded-full px-2 py-[2px] text-[11px] font-semibold" style={{ background: meta.fill, color: meta.color }}>
            {meta.label}
          </span>
          {annotation?.text ? (
            <span className="text-[12px] italic" style={{ color: heather ? C.body : 'rgba(255,255,255,0.85)' }}>
              {annotation.text}
            </span>
          ) : null}
        </span>
      ) : null}
    </TranscriptBubble>
  );
}

function GradeSheet({
  turn,
  annotation,
  onSave,
  onRemove,
  onClose,
}: {
  turn: TesterTranscriptTurn | null;
  annotation: TesterAnnotation | undefined;
  onSave: (severity: TesterSeverity, text: string) => void;
  onRemove: () => void;
  onClose: () => void;
}) {
  const [severity, setSeverity] = useState<TesterSeverity | null>(annotation?.severity ?? null);
  const [text, setText] = useState(annotation?.text ?? '');

  useEffect(() => {
    setSeverity(annotation?.severity ?? null);
    setText(annotation?.text ?? '');
  }, [annotation, turn?.idx]);

  const noteNeedsText = severity === 'note' && !text.trim();

  return (
    <BottomSheet open={turn !== null} onClose={onClose} title="Grade this line">
      {turn ? (
        <div>
          <div className="rounded-2xl px-4 py-3 text-[13.5px] leading-[1.5]" style={{ background: '#F1F4F8', color: C.body }}>
            <span className="font-semibold" style={{ color: C.ink }}>
              {turn.role === 'assistant' ? 'Heather: ' : 'You: '}
            </span>
            {turn.text.length > 240 ? `${turn.text.slice(0, 240)}…` : turn.text}
          </div>

          <div className="mt-4 grid grid-cols-2 gap-2">
            {TESTER_SEVERITIES.map((option) => {
              const selected = severity === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => setSeverity(option.value)}
                  className="rounded-2xl px-3 py-2.5 text-left transition active:scale-[0.97]"
                  style={{ background: selected ? option.fill : '#FFFFFF', boxShadow: selected ? `inset 0 0 0 2px ${option.color}` : 'inset 0 0 0 1px #E3E8EF' }}
                >
                  <div className="text-[14px] font-semibold" style={{ color: option.color }}>
                    {option.label}
                  </div>
                  <div className="text-[12px] leading-[1.35]" style={{ color: C.body }}>
                    {option.hint}
                  </div>
                </button>
              );
            })}
          </div>

          <textarea
            value={text}
            onChange={(event) => setText(event.target.value)}
            placeholder={severity === 'note' ? 'Your note' : 'Why? What should she have said? (optional)'}
            rows={3}
            maxLength={1000}
            className="mt-3 w-full resize-none rounded-2xl border bg-white px-4 py-3 text-[16px] leading-[1.5] outline-none focus:border-[#4E7BA6] focus:shadow-[0_0_0_4px_rgba(167,207,242,0.45)]"
            style={{ borderColor: '#E3E8EF', color: C.ink }}
          />

          <div className="mt-3 flex gap-3">
            {annotation ? (
              <GhostButton onClick={onRemove} className="!h-[52px] !w-[110px] shrink-0">
                Remove
              </GhostButton>
            ) : null}
            <PrimaryButton disabled={!severity || noteNeedsText} onClick={() => severity && onSave(severity, text.trim())} className="!h-[52px]">
              Save grade
            </PrimaryButton>
          </div>
        </div>
      ) : null}
    </BottomSheet>
  );
}

export function TranscriptReview({
  session,
  step,
  onContinue,
}: {
  session: TesterSessionView;
  step: TesterCallStep;
  onContinue: () => void;
}) {
  const callId = session.steps[step].review?.id ?? null;
  const [transcript, setTranscript] = useState<TesterTranscriptView | null>(null);
  const [loadError, setLoadError] = useState('');
  const [annotations, setAnnotations] = useState<TesterAnnotation[]>([]);
  const [openTurn, setOpenTurn] = useState<TesterTranscriptTurn | null>(null);
  const [saveError, setSaveError] = useState('');

  useEffect(() => {
    if (!callId) return undefined;
    let cancelled = false;
    setTranscript(null);
    setLoadError('');
    testerApi
      .transcript(callId)
      .then((loaded) => {
        if (cancelled) return;
        setTranscript(loaded);
        setAnnotations(loaded.annotations);
      })
      .catch(() => {
        if (!cancelled) setLoadError('This transcript could not be loaded.');
      });
    return () => {
      cancelled = true;
    };
  }, [callId]);

  const persist = useCallback(
    async (next: TesterAnnotation[]) => {
      if (!callId) return;
      const previous = annotations;
      setAnnotations(next);
      setSaveError('');
      try {
        setAnnotations(await testerApi.saveAnnotations(callId, next));
      } catch {
        setAnnotations(previous);
        setSaveError('That grade did not save. Please try again.');
      }
    },
    [annotations, callId]
  );

  const save = (severity: TesterSeverity, text: string) => {
    if (!openTurn) return;
    const others = annotations.filter((annotation) => annotation.turn_idx !== openTurn.idx);
    void persist([...others, { turn_idx: openTurn.idx, severity, text, audio_ref: null }].sort((a, b) => a.turn_idx - b.turn_idx));
    setOpenTurn(null);
  };

  const remove = () => {
    if (!openTurn) return;
    void persist(annotations.filter((annotation) => annotation.turn_idx !== openTurn.idx));
    setOpenTurn(null);
  };

  const callLabel = step === 'teach_back' ? 'call 1' : 'call 2';

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0">
        <Eyebrow>Review {callLabel}</Eyebrow>
        <Title>Tap any line to grade it</Title>
        <p className="mt-2 text-[14px] leading-[1.55]" style={{ color: C.body }}>
          Mark what was unsafe, missed or exactly right. Even two or three lines help. You can skip this.
        </p>
        {session.steps[step].review ? (
          <div className="mt-3">
            <AlertsSummary alerts={session.steps[step].review?.alerts ?? []} compact />
          </div>
        ) : null}
      </div>

      <div
        className="cc-portal mt-4 min-h-0 flex-1 overflow-y-auto overscroll-contain rounded-[22px] px-3 py-4"
        style={{
          background: 'var(--cc-paper-2, #f1f3f5)',
          boxShadow: 'inset 0 0 0 1px rgba(78,123,166,0.16), 0 10px 30px -18px rgba(78,123,166,0.35)',
          WebkitOverflowScrolling: 'touch',
        }}
        aria-label={`Transcript of ${callLabel}`}
      >
        {!callId ? (
          <div className="px-2 py-6 text-center text-[14px]" style={{ color: C.body }}>
            There is no finished call to show here.
          </div>
        ) : loadError ? (
          <div className="rounded-2xl px-4 py-6 text-center text-[14px]" style={{ background: C.coralTint, color: '#8C3423' }}>
            {loadError}
          </div>
        ) : !transcript ? (
          <div className="space-y-2.5" aria-label="Loading the transcript">
            {[72, 54, 86, 60].map((width, position) => (
              <div
                key={width}
                className={`h-12 animate-pulse rounded-[20px] ${position % 2 ? 'ml-auto' : ''}`}
                style={{ width: `${width}%`, background: 'rgba(255,255,255,0.85)' }}
              />
            ))}
          </div>
        ) : transcript.turns.length === 0 ? (
          <div className="px-2 py-6 text-center text-[14px]" style={{ color: C.body }}>
            Nothing was said on this call.
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            {transcript.turns.map((turn) => (
              <Bubble
                key={turn.idx}
                turn={turn}
                initials={(session.firstName.trim()[0] ?? '?').toUpperCase()}
                annotation={annotations.find((annotation) => annotation.turn_idx === turn.idx)}
                onTap={() => setOpenTurn(turn)}
              />
            ))}
          </div>
        )}
      </div>

      <div className="shrink-0 pt-4">
        {saveError ? (
          <div className="mb-2 text-center text-[13px]" style={{ color: C.coralDeep }}>
            {saveError}
          </div>
        ) : null}
        <PrimaryButton onClick={onContinue}>
          {annotations.length > 0 ? `Continue (${annotations.length} graded)` : 'Continue without grading'}
        </PrimaryButton>
      </div>

      <GradeSheet
        turn={openTurn}
        annotation={openTurn ? annotations.find((annotation) => annotation.turn_idx === openTurn.idx) : undefined}
        onSave={save}
        onRemove={remove}
        onClose={() => setOpenTurn(null)}
      />
    </div>
  );
}
