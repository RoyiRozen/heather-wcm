/**
 * Clinician input modal — the capture surface of the clinician input layer.
 *
 * Opened from the Test Lab header. The clinician picks the checkpoint they're
 * reacting to, quotes transcript lines as ✓ worked / ✗ problem / note, and
 * writes or dictates free-form feedback. Submit fires the background triage
 * run and returns immediately; the panel shows a status chip that polls.
 *
 * Voice: MediaRecorder → POST /api/clinician-feedback/audio → the raw
 * transcription lands IN THE TEXTAREA for the clinician to edit/confirm — the
 * edited text is what triage consumes (raw STT is kept server-side for audit).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CheckCircle2, LoaderCircle, Mic, Square, X } from 'lucide-react';
import { toast } from 'sonner';
import {
  api,
  type ClinicianFeedbackContextStep,
  type FeedbackReferencedMessage,
} from '../../api';

const MAX_RECORDING_MS = 5 * 60 * 1000;

interface ClinicianInputModalProps {
  patientId: string;
  runId?: string | null;
  /** The step to preselect (usually the just-completed checkpoint). */
  defaultStepId?: string | null;
  onClose: () => void;
  /** Called with the created feedback id so the panel can poll triage status. */
  onSubmitted: (feedbackId: string) => void;
}

/** OpenAI-format message content → display text. */
function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part && typeof part === 'object' && 'text' in part ? String((part as { text?: unknown }).text ?? '') : ''
      )
      .join(' ')
      .trim();
  }
  return '';
}

const QUOTE_LABELS: Array<{ key: FeedbackReferencedMessage['label']; text: string; bg: string; fg: string }> = [
  { key: 'good', text: '✓ worked', bg: '#E5F0EA', fg: '#4E8C73' },
  { key: 'bad', text: '✗ problem', bg: '#FBE7E0', fg: '#D2553F' },
  { key: 'note', text: 'note', bg: 'rgba(167,207,242,.22)', fg: 'var(--cc-sky-deep)' },
];

type RecorderPhase = 'idle' | 'recording' | 'transcribing';

export default function ClinicianInputModal({
  patientId,
  runId,
  defaultStepId,
  onClose,
  onSubmitted,
}: ClinicianInputModalProps) {
  const [steps, setSteps] = useState<ClinicianFeedbackContextStep[]>([]);
  const [contextLoaded, setContextLoaded] = useState(false);
  const [selectedStepId, setSelectedStepId] = useState<string | null>(defaultStepId ?? null);
  const [quotes, setQuotes] = useState<Record<number, FeedbackReferencedMessage['label']>>({});
  const [body, setBody] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Voice recorder state
  const [recorderPhase, setRecorderPhase] = useState<RecorderPhase>('idle');
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [audioLocator, setAudioLocator] = useState<string | null>(null);
  const [rawTranscription, setRawTranscription] = useState<string | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const recordingTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    let cancelled = false;
    api
      .getClinicianFeedbackContext(patientId)
      .then((context) => {
        if (cancelled) return;
        setSteps(context.steps);
        setContextLoaded(true);
        // Default to the requested step if it has a transcript, else the most
        // recent completed one.
        const preferred = context.steps.find((step) => step.id === defaultStepId);
        const fallback = context.steps[context.steps.length - 1];
        setSelectedStepId((current) => current && context.steps.some((s) => s.id === current)
          ? current
          : (preferred ?? fallback)?.id ?? null);
      })
      .catch(() => {
        if (!cancelled) {
          setContextLoaded(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [patientId, defaultStepId]);

  // Stop the recorder and revoke the preview URL if the modal unmounts mid-flow.
  useEffect(() => {
    return () => {
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
        mediaRecorderRef.current.stop();
        mediaRecorderRef.current.stream.getTracks().forEach((track) => track.stop());
      }
      if (recordingTimerRef.current) window.clearInterval(recordingTimerRef.current);
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const selectedStep = steps.find((step) => step.id === selectedStepId) ?? null;

  const toggleQuote = (index: number, label: FeedbackReferencedMessage['label']) => {
    setQuotes((current) => {
      const next = { ...current };
      if (next[index] === label) delete next[index];
      else next[index] = label;
      return next;
    });
  };

  const startRecording = useCallback(async () => {
    setError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : 'audio/webm';
      const recorder = new MediaRecorder(stream, { mimeType });
      chunksRef.current = [];
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunksRef.current.push(event.data);
      };
      recorder.onstop = async () => {
        stream.getTracks().forEach((track) => track.stop());
        const blob = new Blob(chunksRef.current, { type: mimeType });
        if (blob.size === 0) {
          setRecorderPhase('idle');
          return;
        }
        setPreviewUrl((old) => {
          if (old) URL.revokeObjectURL(old);
          return URL.createObjectURL(blob);
        });
        setRecorderPhase('transcribing');
        try {
          const result = await api.uploadClinicianFeedbackAudio(blob);
          setAudioLocator(result.audioLocator);
          setRawTranscription(result.transcription);
          // STT is imperfect: the transcription lands in the textarea for the
          // clinician to edit — the edited text is what triage consumes.
          setBody((current) => (current.trim() ? `${current.trim()}\n\n${result.transcription}` : result.transcription));
        } catch (uploadError) {
          setError(uploadError instanceof Error ? uploadError.message : 'Voice memo upload failed');
        } finally {
          setRecorderPhase('idle');
        }
      };
      recorder.start();
      mediaRecorderRef.current = recorder;
      setRecorderPhase('recording');
      setRecordingSeconds(0);
      const startedAt = Date.now();
      recordingTimerRef.current = window.setInterval(() => {
        const elapsed = Date.now() - startedAt;
        setRecordingSeconds(Math.round(elapsed / 1000));
        if (elapsed >= MAX_RECORDING_MS && recorder.state === 'recording') recorder.stop();
      }, 500);
    } catch {
      setError('Microphone access was denied. Type your feedback instead.');
    }
  }, []);

  const stopRecording = useCallback(() => {
    if (recordingTimerRef.current) {
      window.clearInterval(recordingTimerRef.current);
      recordingTimerRef.current = undefined;
    }
    const recorder = mediaRecorderRef.current;
    if (recorder && recorder.state === 'recording') recorder.stop();
  }, []);

  const submit = async () => {
    if (!body.trim() && !audioLocator) {
      setError('Write, dictate, or record what you noticed before submitting.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const referencedMessages: FeedbackReferencedMessage[] = selectedStep
        ? Object.entries(quotes).map(([index, label]) => {
            const messageIndex = Number(index);
            return {
              startIndex: messageIndex,
              endIndex: messageIndex,
              quote: messageText(selectedStep.messages[messageIndex]?.content).slice(0, 2000),
              label,
            };
          })
        : [];
      const { feedback } = await api.submitClinicianFeedback({
        patientId,
        runId: runId ?? undefined,
        stepId: selectedStep?.id,
        transcriptId: selectedStep?.transcriptId,
        inputMode: audioLocator ? 'voice' : 'text',
        body: body.trim() || undefined,
        audioLocator: audioLocator ?? undefined,
        audioTranscriptionRaw: rawTranscription ?? undefined,
        referencedMessages,
        stepContext: selectedStep
          ? { protocolDay: selectedStep.protocolDay, variant: selectedStep.variant, label: selectedStep.label }
          : undefined,
      });
      toast.success('Feedback submitted, triage started');
      onSubmitted(feedback.id);
      onClose();
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : 'Failed to submit feedback');
      setSubmitting(false);
    }
  };

  // Portaled to <body>: the app content sits inside `.app-content-zoom`
  // (zoom: 0.8 / transform fallback), which makes `position: fixed` anchor to
  // the zoomed container instead of the viewport — the overlay rendered inline
  // was cut off at the top and unscrollable. `cc-portal` re-supplies the brand
  // CSS variables outside `.cc-root` (same pattern as PatientEvalScorecard).
  const modal = (
    <div
      className="cc-portal fixed inset-0 z-[1000] flex items-center justify-center bg-[rgba(31,43,55,0.45)] p-4 backdrop-blur-[3px]"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="clinician-input-title"
    >
      <div
        className="flex max-h-[85vh] w-full max-w-3xl flex-col overflow-hidden rounded-[20px] bg-white shadow-[var(--cc-shadow-lg)]"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="flex shrink-0 items-start justify-between gap-4 border-b border-[var(--cc-line)] px-6 py-4">
          <div className="min-w-0">
            <div className="cc-eyebrow mb-1">Clinician input</div>
            <h3 id="clinician-input-title" className="text-lg font-semibold leading-snug text-[var(--cc-slate)]">What did you notice on this call?</h3>
            <p className="mt-0.5 text-[13px] leading-snug" style={{ color: 'var(--cc-ink-soft)' }}>
              Your feedback is attached to the exact transcript and triaged into engineering proposals automatically.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] text-[var(--cc-ink-soft)] transition-colors hover:bg-gray-100 hover:text-[var(--cc-slate)]"
          >
            <X size={18}/>
          </button>
        </header>

        <div className="cc-scroll min-h-0 flex-1 overflow-y-auto px-6 py-5">
          {/* Zone 1 — what are you reacting to? */}
          <div className="text-[13px] font-semibold text-[var(--cc-slate)]">What are you reacting to?</div>
          {!contextLoaded ? (
            <p className="mt-2 flex items-center gap-2 text-sm" style={{ color: 'var(--cc-ink-soft)' }}><LoaderCircle className="animate-spin" size={14}/> Loading completed checkpoints…</p>
          ) : steps.length === 0 ? (
            <p className="mt-2 text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
              No completed checkpoint with a transcript yet. General feedback is still welcome below.
            </p>
          ) : (
            <>
              <div className="mt-2 flex flex-wrap gap-2">
                {steps.map((step) => (
                  <button
                    key={step.id}
                    onClick={() => { setSelectedStepId(step.id); setQuotes({}); }}
                    type="button"
                    aria-pressed={selectedStepId === step.id}
                    className="min-h-[32px] rounded-full px-3 py-1.5 text-[13px] font-semibold"
                    style={selectedStepId === step.id
                      ? { background: 'rgba(167,207,242,.28)', color: 'var(--cc-sky-deep)', border: '1px solid var(--cc-sky-deep)' }
                      : { background: 'var(--cc-paper-2)', color: 'var(--cc-ink-soft)', border: '1px solid var(--cc-line)' }}
                  >
                    Day {step.protocolDay} · {step.label}
                  </button>
                ))}
              </div>
              {selectedStep && (
                <div className="mt-3 max-h-64 overflow-y-auto rounded-xl border p-3" style={{ borderColor: 'var(--cc-line)', background: 'var(--cc-paper-2)' }}>
                  {selectedStep.messages.map((message, index) => {
                    const text = messageText(message.content);
                    if (!text || message.role === 'system' || message.role === 'developer') return null;
                    const active = quotes[index];
                    return (
                      <div key={index} className="mb-2 rounded-lg p-2" style={{ background: active ? 'white' : 'transparent' }}>
                        <div className="flex flex-wrap items-baseline justify-between gap-2">
                          <span className="text-xs font-bold uppercase" style={{ color: message.role === 'assistant' ? 'var(--cc-sky-deep)' : '#B57A43' }}>
                            {message.role === 'assistant' ? 'Heather' : 'Patient'}
                          </span>
                          <span className="flex gap-1">
                            {QUOTE_LABELS.map((quoteLabel) => (
                              <button
                                key={quoteLabel.key}
                                onClick={() => toggleQuote(index, quoteLabel.key)}
                                type="button"
                                aria-pressed={active === quoteLabel.key}
                                className="min-h-[24px] rounded-full px-2.5 py-0.5 text-xs font-semibold"
                                style={active === quoteLabel.key
                                  ? { background: quoteLabel.bg, color: quoteLabel.fg, border: `1px solid ${quoteLabel.fg}` }
                                  : { background: 'white', color: 'var(--cc-ink-soft)', border: '1px solid var(--cc-line)' }}
                              >
                                {quoteLabel.text}
                              </button>
                            ))}
                          </span>
                        </div>
                        <p className="mt-1 text-sm leading-relaxed" style={{ color: 'var(--cc-ink)' }}>{text}</p>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}

          {/* Zone 2 — free-form input + voice */}
          <label htmlFor="clinician-input-body" className="mt-5 block text-[13px] font-semibold text-[var(--cc-slate)]">Your feedback</label>
          <textarea
            value={body}
            onChange={(event) => setBody(event.target.value)}
            rows={5}
            placeholder="What went wrong? What was good? What would be ideal?"
            id="clinician-input-body"
            className="mt-1.5 block w-full resize-y rounded-[10px] border px-3 py-2.5 text-sm leading-relaxed"
            style={{ borderColor: 'var(--cc-line-strong)', background: 'white', color: 'var(--cc-ink)' }}
          />
          <div className="mt-2 flex flex-wrap items-center gap-3">
            {recorderPhase === 'idle' && (
              <button
                onClick={() => void startRecording()}
                type="button"
                className="cc-btn cc-btn--sm min-h-[36px]"
              >
                <Mic size={14}/> {audioLocator ? 'Re-record voice memo' : 'Record a voice memo'}
              </button>
            )}
            {recorderPhase === 'recording' && (
              <button
                onClick={stopRecording}
                type="button"
                className="inline-flex min-h-[36px] items-center gap-2 rounded-[10px] px-3 text-[13px] font-semibold tabular-nums"
                style={{ background: 'var(--cc-red-bg)', color: '#8c3829', border: '1px solid #f5b3a2' }}
              >
                <Square size={13}/> Stop · {Math.floor(recordingSeconds / 60)}:{String(recordingSeconds % 60).padStart(2, '0')} (max 5:00)
              </button>
            )}
            {recorderPhase === 'transcribing' && (
              <span className="inline-flex items-center gap-2 text-[13px] font-semibold" style={{ color: 'var(--cc-sky-deep)' }}>
                <LoaderCircle className="animate-spin" size={14}/> Transcribing your memo…
              </span>
            )}
            {audioLocator && recorderPhase === 'idle' && (
              <span className="inline-flex items-center gap-1.5 text-[13px] font-semibold" style={{ color: 'var(--cc-green)' }}>
                <CheckCircle2 size={13}/> Voice memo attached
              </span>
            )}
            {previewUrl && recorderPhase === 'idle' && <audio controls src={previewUrl} className="h-8" />}
          </div>
          {rawTranscription !== null && (
            <p className="mt-2 text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
              The transcription was added to the text box. Please correct anything the transcriber misheard before submitting.
            </p>
          )}

          {error && <div className="cc-banner cc-banner--error mt-4" role="alert">{error}</div>}
        </div>

        {/* Zone 3 — submit */}
        <footer className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-[var(--cc-line)] px-6 py-4">
          <span className="min-w-0 text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
            {Object.keys(quotes).length > 0
              ? `${Object.keys(quotes).length} transcript line${Object.keys(quotes).length === 1 ? '' : 's'} quoted`
              : 'Tip: mark transcript lines above as ✓ worked / ✗ problem'}
          </span>
          <div className="ml-auto flex gap-3">
            <button type="button" onClick={onClose} className="cc-btn min-h-[40px]">Cancel</button>
            <button
              disabled={submitting || recorderPhase !== 'idle'}
              onClick={() => void submit()}
              type="button"
              className="cc-btn cc-btn--primary min-h-[40px]"
            >
              {submitting && <LoaderCircle className="animate-spin" size={14}/>} Submit feedback
            </button>
          </div>
        </footer>
      </div>
    </div>
  );

  return createPortal(modal, document.body);
}
